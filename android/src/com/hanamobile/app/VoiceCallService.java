package com.hanamobile.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.util.Log;

import java.lang.ref.WeakReference;

/**
 * 一通「闲聊语音通话」在原生这一半：让进程活着、把音频通道交给通话、在通知栏挂一条常驻计时。
 *
 * 为什么需要它（和 TurnWatchService 是同一类问题、不同的代价）：
 * ColorOS 一类 OEM 的冻结管理器在 App 切后台约 20 秒后冻住整个进程。生成中冻住只是晚了
 * 一条通知；通话中冻住等于麦克风采集、TTS 播放、WS 心跳一起停——用户看到的是「对面突然哑了」。
 * 前台服务是目前唯一不用额外权限、又确实能挡住这类冻结的钩子，通话期间必须有一个。
 *
 * 为什么音频在这里而不是在页面里：WebView 里的 getUserMedia 只能采到声音，管不了
 * AudioManager 的模式与路由。要让系统级硬件 AEC 生效、要让「外放 / 听筒」真的切换、
 * 要在系统来电时让页面知道「焦点被抢了」，都只能在这一层做。页面负责采集与播放，
 * 这里只负责把它放进「一通电话」的语境里。
 *
 * 这个服务不做的事：不碰 WebSocket、不碰音频字节、不判断通话该不该结束。
 * 判断全在页面（web/casual-call-store.js），这里只按 Intent 动作干活。
 */
public class VoiceCallService extends Service {

    private static final String TAG = "HanaMobile";

    /* ---------------- Intent 契约（MainActivity 与通知栏都按这几个常量讲话） ---------------- */

    /** 开始 / 刷新一通通话：带 EXTRA_AGENT_NAME 与 EXTRA_ROUTE。 */
    public static final String ACTION_START_CALL = "com.hanamobile.app.action.START_VOICE_CALL";
    /** 只切路由：带 EXTRA_ROUTE。 */
    public static final String ACTION_SET_ROUTE = "com.hanamobile.app.action.SET_VOICE_CALL_ROUTE";
    /** 结束通话：服务自己收尾（MainActivity 也会直接 stopService）。 */
    public static final String ACTION_STOP_CALL = "com.hanamobile.app.action.STOP_VOICE_CALL";
    /**
     * 通知栏「挂断」。这是一个**发给 MainActivity** 的动作（不是发给本服务的）：
     * 挂断要先让页面把 WS、麦克风轨道、AudioContext 都收干净，服务只是页面收尾的一部分。
     * 直接在本服务里自杀会让页面留在「还在通话」的状态里，下一次点「打电话」就拨不出去。
     */
    public static final String ACTION_HANGUP_VOICE_CALL = "com.hanamobile.app.action.HANGUP_VOICE_CALL";
    public static final String EXTRA_AGENT_NAME = "hana.voiceCall.agentName";
    public static final String EXTRA_ROUTE = "hana.voiceCall.route";

    /** 路由取值；与页面侧 AudioRoute 同一套字面量。 */
    public static final String ROUTE_SPEAKER = "speaker";
    public static final String ROUTE_EARPIECE = "earpiece";

    /* ---------------- 通知 ---------------- */

    /**
     * 独立通道：通话通知是「一直在那儿的、带计时的」，和完成提醒 / 生成保活混一个通道，
     * 用户嫌烦关掉它就会连完成提醒一起关掉。
     */
    public static final String CHANNEL_ID_CALL = "hana_voice_call";
    private static final CharSequence CHANNEL_NAME_CALL = "闲聊语音通话";
    /**
     * 与完成通知（0x48414E41）、生成保活（0x48414E42）错开：
     * ID 撞上就是两条通知互相覆盖，通话那条会把「回复已完成」顶掉。
     */
    private static final int NOTIFICATION_ID_CALL = 0x48414E43;
    /** 点通知回通话界面；与「挂断」的请求码错开，否则两个 PendingIntent 会被当成同一个。 */
    private static final int REQUEST_CODE_OPEN = 2;
    private static final int REQUEST_CODE_HANGUP = 3;
    /** 助手名的字符上限：锁屏通知只看得见一行，再长也显示不出来。 */
    private static final int AGENT_NAME_MAX = 64;

    /* ---------------- 时长 ---------------- */

    /**
     * CPU 唤醒锁的硬超时。绝不无限持锁：Activity 被系统回收后没人来 stopService，
     * 一条无限期的 PARTIAL_WAKE_LOCK 会一直吃掉待机功耗。
     */
    private static final long WAKE_LOCK_MAX_MS = 32L * 60L * 1000L;
    /**
     * 服务自己的兜底时长，比服务端 30 分钟通话上限多一分钟。
     * 只在「页面先没了」（进程被回收、用户从最近任务里划掉）时生效：
     * 那时没有任何人会来 stopService，不自收手就永远挂着一条假通话。
     */
    private static final long SERVICE_MAX_MS = 31L * 60L * 1000L;
    private static final String WAKE_LOCK_TAG = "hana:voice_call";

    /**
     * 焦点变化往 Activity 报的信道。用静态弱引用而不是包内广播：
     * 广播要动态注册接收器、targetSdk 33+ 还要显式标 NOT_EXPORTED，只为传一个布尔不值当；
     * 弱引用则保证 Activity 被回收后这条静态引用不会把它钉在内存里。
     */
    public interface AudioFocusListener {
        /** @param permanent true = AUDIOFOCUS_LOSS（系统来电等永久抢占），false = 临时丢失 */
        void onAudioFocusLost(boolean permanent);
    }

    private static volatile WeakReference<AudioFocusListener> focusListenerRef = null;

    /** 登记焦点监听（MainActivity 在开始通话时登记；传 null 表示注销）。 */
    public static void setAudioFocusListener(AudioFocusListener listener) {
        focusListenerRef = listener == null ? null : new WeakReference<>(listener);
    }

    private static void notifyFocusLost(boolean permanent) {
        WeakReference<AudioFocusListener> ref = focusListenerRef;
        AudioFocusListener listener = ref == null ? null : ref.get();
        if (listener == null) return;
        try {
            listener.onAudioFocusLost(permanent);
        } catch (Throwable t) {
            // 监听方（Activity）自己的事：报不出去也不能把服务带崩
            Log.w(TAG, "voice call focus listener failed", t);
        }
    }

    private Handler handler;
    private Runnable expire;
    /** 已经决定退场（前台被拒、或 onDestroy 已走到）。onStartCommand 可能晚一脚，别在此时再排计时器。 */
    private boolean stopping;
    /** 通知计时器的起点；只在第一次 start 时定一次，后到的路由刷新不该把计时重置。 */
    private long callStartedAt;
    private String agentName = "";
    private String route = ROUTE_SPEAKER;

    private PowerManager.WakeLock wakeLock;
    private AudioManager audioManager;
    private AudioFocusRequest focusRequest;
    /** 焦点现在是不是在我们手上。AUDIOFOCUS_LOSS 之后系统已经收走，别再去 abandon 一个不存在的焦点。 */
    private boolean focusHeld;
    /** 进通话前的扬声器开关状态；null = 还没动过（onDestroy 据此决定要不要还原）。 */
    private Boolean speakerBeforeCall;

    private final AudioManager.OnAudioFocusChangeListener focusListenerImpl = change -> {
        switch (change) {
            case AudioManager.AUDIOFOCUS_LOSS:
                // 永久丢失（系统来电、别的通话类应用抢走）：焦点已不在我们这儿
                focusHeld = false;
                Log.i(TAG, "voice call audio focus lost");
                notifyFocusLost(true);
                break;
            case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT:
                Log.i(TAG, "voice call audio focus lost transient");
                notifyFocusLost(false);
                break;
            case AudioManager.AUDIOFOCUS_GAIN:
                focusHeld = true;
                Log.i(TAG, "voice call audio focus regained");
                break;
            default:
                // LOSS_TRANSIENT_CAN_DUCK 之类：通话语音不该被自动压小，也就不必惊动页面
                break;
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        // 通道先建好（API 26+ 重复建是幂等的）：通知可能在任何时刻被刷新。
        ensureChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (stopping) return START_NOT_STICKY;
        try {
            String action = intent == null ? null : intent.getAction();
            if (ACTION_STOP_CALL.equals(action)) {
                Log.i(TAG, "voice call service stop requested");
                stopSelf();
                return START_NOT_STICKY;
            }
            if (ACTION_SET_ROUTE.equals(action)) {
                // 路由刷新也走 startForegroundService：服务已经在前台时是幂等的；
                // 万一它被 ROM 杀掉过，这样至少能带着「正在通话」的通知重新站起来。
                if (!startForegroundOrStop()) return START_NOT_STICKY;
                applyRoute(intent.getStringExtra(EXTRA_ROUTE));
                scheduleExpiry();
                return START_NOT_STICKY;
            }
            // 开始 / 刷新通话（action 为空也按开始处理：MainActivity 只用显式动作，这里是兜底）
            if (intent != null) {
                String name = MainActivity.clampNotificationText(
                        intent.getStringExtra(EXTRA_AGENT_NAME), AGENT_NAME_MAX);
                if (!name.isEmpty()) agentName = name;
                String wanted = normalizeRoute(intent.getStringExtra(EXTRA_ROUTE));
                if (!wanted.isEmpty()) route = wanted;
            }
            if (!startForegroundOrStop()) return START_NOT_STICKY;
            if (callStartedAt <= 0L) callStartedAt = System.currentTimeMillis();
            acquireWakeLock();
            requestAudioFocus();
            enterCommunicationMode();
            applyRoute(route);
            // 重复 start 会把兜底计时器往后推：这与 TurnWatchService 同一个约定
            scheduleExpiry();
        } catch (Throwable t) {
            // 5 秒内没进前台会 RemoteServiceException 崩进程；这里把任何异常都收成「自己退场」
            Log.w(TAG, "voice call service start failed", t);
            stopping = true;
            stopSelf();
        }
        // 被系统杀掉后不要自己爬起来：通话的参照物（WS、音频引擎）全在页面里，
        // 重启一个空服务既没人让它停，也没有要保活的通话。
        return START_NOT_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;                     // 不给任何进程绑：所有交互都走 Intent 动作
    }

    @Override
    public void onDestroy() {
        stopping = true;
        // 顺序有讲究：先把还在排队的定时器摘掉（否则它可能在下面几步之间开火），
        // 再依次交出 CPU 唤醒锁、音频焦点、音频模式，最后收回通知。
        if (handler != null && expire != null) handler.removeCallbacks(expire);
        expire = null;
        handler = null;
        releaseWakeLock();
        abandonAudioFocus();
        restoreAudioMode();
        // 服务停了就得把那条「正在通话」收回去：留着就是一条永远为真的假消息。
        stopForeground(STOP_FOREGROUND_REMOVE);
        Log.i(TAG, "voice call service stopped");
        super.onDestroy();
    }

    /* ------------------------------------------------------------------ */
    /* 前台：类型必须显式声明，否则 targetSdk 34+ 直接抛异常                  */
    /* ------------------------------------------------------------------ */

    /**
     * 进入前台。API 29+ 走三参版显式声明 microphone 类型，API 26–28 走两参版（类型由
     * manifest 里那条 foregroundServiceType 解析）。
     *
     * 整套 try/catch (Throwable) 是硬要求：targetSdk 36 上麦克风前台服务要求
     * 「Activity 正在前台 + RECORD_AUDIO 已授权」，源码侧能做的检查都做了，但 ROM 策略、
     * 通知被整体关掉、类型不被认仍然可能让这一步抛。通话退化成「没有保活」可以接受，
     * 把承载 WebView 的主进程带走不行。
     *
     * @return 是否成功进入前台；false 表示已经决定退场
     */
    private boolean startForegroundOrStop() {
        Notification notification = buildNotification();
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIFICATION_ID_CALL, notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
            } else {
                startForeground(NOTIFICATION_ID_CALL, notification);
            }
            return true;
        } catch (Throwable t) {
            Log.w(TAG, "voice call foreground start failed", t);
            stopping = true;
            stopSelf();
            return false;
        }
    }

    private void scheduleExpiry() {
        if (handler == null) handler = new Handler(Looper.getMainLooper());
        if (expire != null) handler.removeCallbacks(expire);
        expire = () -> {
            expire = null;
            Log.i(TAG, "voice call service expired");
            stopSelf();
        };
        handler.postDelayed(expire, SERVICE_MAX_MS);
    }

    /* ------------------------------------------------------------------ */
    /* CPU：PARTIAL_WAKE_LOCK，硬超时                                        */
    /* ------------------------------------------------------------------ */

    private void acquireWakeLock() {
        try {
            if (wakeLock == null) {
                PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
                if (pm == null) return;
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, WAKE_LOCK_TAG);
                // 非引用计数：重复 acquire 只刷新超时，不会攒出几条释放不掉的计数。
                wakeLock.setReferenceCounted(false);
            }
            wakeLock.acquire(WAKE_LOCK_MAX_MS);
        } catch (Throwable t) {
            Log.w(TAG, "voice call wake lock failed", t);
        }
    }

    private void releaseWakeLock() {
        PowerManager.WakeLock lock = wakeLock;
        wakeLock = null;
        if (lock == null) return;
        try {
            if (lock.isHeld()) lock.release();
        } catch (Throwable t) {
            Log.w(TAG, "voice call wake lock release failed", t);
        }
    }

    /* ------------------------------------------------------------------ */
    /* 音频焦点与模式                                                        */
    /* ------------------------------------------------------------------ */

    private AudioManager audioManager() {
        if (audioManager == null) {
            audioManager = (AudioManager) getSystemService(AUDIO_SERVICE);
        }
        return audioManager;
    }

    /**
     * 申请通话级音频焦点：AUDIOFOCUS_GAIN_TRANSIENT + USAGE_VOICE_COMMUNICATION + CONTENT_TYPE_SPEECH。
     *
     * TRANSIENT 而不是 GAIN：通话是「插进来的一段」，不该把用户正在听的音乐永久按下去；
     * VOICE_COMMUNICATION 这个 usage 才是系统愿意打开硬件 AEC 的那把钥匙。
     */
    private void requestAudioFocus() {
        AudioManager am = audioManager();
        if (am == null) return;
        try {
            if (focusRequest == null) {
                AudioAttributes attributes = new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build();
                focusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                        .setAudioAttributes(attributes)
                        // 通话语音被「压小」等于听不清：宁可直接让出焦点，也不 duck
                        .setWillPauseWhenDucked(false)
                        .setOnAudioFocusChangeListener(focusListenerImpl)
                        .build();
            }
            focusHeld = am.requestAudioFocus(focusRequest) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
            Log.i(TAG, "voice call audio focus " + (focusHeld ? "granted" : "refused"));
        } catch (Throwable t) {
            Log.w(TAG, "voice call audio focus request failed", t);
        }
    }

    private void abandonAudioFocus() {
        AudioManager am = audioManager;
        if (am == null || focusRequest == null || !focusHeld) {
            focusHeld = false;
            return;
        }
        focusHeld = false;
        try {
            am.abandonAudioFocusRequest(focusRequest);
        } catch (Throwable t) {
            Log.w(TAG, "voice call audio focus abandon failed", t);
        }
    }

    /**
     * 进 MODE_IN_COMMUNICATION：系统据此打开硬件回声消除（AEC）与通话级降噪。
     * 页面那边只是 getUserMedia；没有这一步，外放时助手会听见自己。
     */
    private void enterCommunicationMode() {
        AudioManager am = audioManager();
        if (am == null) return;
        try {
            am.setMode(AudioManager.MODE_IN_COMMUNICATION);
        } catch (Throwable t) {
            Log.w(TAG, "voice call audio mode failed", t);
        }
    }

    /** 退出时把音频模式与扬声器状态还原成进来之前的样子。 */
    private void restoreAudioMode() {
        AudioManager am = audioManager;
        if (am == null) return;
        Boolean before = speakerBeforeCall;
        speakerBeforeCall = null;
        try {
            am.setMode(AudioManager.MODE_NORMAL);
        } catch (Throwable t) {
            Log.w(TAG, "voice call audio mode restore failed", t);
        }
        if (before == null) return;
        try {
            am.setSpeakerphoneOn(before);
        } catch (Throwable t) {
            Log.w(TAG, "voice call route restore failed", t);
        }
    }

    /**
     * 切外放 / 听筒。
     *
     * 蓝牙与有线耳机连在机上时不抢：用户插着耳机 / 戴着耳机却从外放出声是明确的错误，
     * 哪怕页面报的是「外放」也保持系统现在的路由（拔掉耳机后下一次刷新才会切）。
     */
    private void applyRoute(String raw) {
        String wanted = normalizeRoute(raw);
        if (wanted.isEmpty()) return;
        route = wanted;
        AudioManager am = audioManager();
        if (am == null) return;
        boolean wantSpeaker = ROUTE_SPEAKER.equals(wanted);
        try {
            if (speakerBeforeCall == null) speakerBeforeCall = am.isSpeakerphoneOn();
            if (wantSpeaker && isHeadsetConnected(am)) {
                Log.i(TAG, "voice call route kept on headset");
                return;
            }
            am.setSpeakerphoneOn(wantSpeaker);
        } catch (Throwable t) {
            Log.w(TAG, "voice call route switch failed", t);
        }
    }

    private static boolean isHeadsetConnected(AudioManager am) {
        try {
            AudioDeviceInfo[] outputs = am.getDevices(AudioManager.GET_DEVICES_OUTPUTS);
            if (outputs == null) return false;
            for (AudioDeviceInfo device : outputs) {
                int type = device.getType();
                if (type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP
                        || type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO
                        || type == AudioDeviceInfo.TYPE_WIRED_HEADSET
                        || type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES
                        || type == AudioDeviceInfo.TYPE_USB_HEADSET) {
                    return true;
                }
                // LE Audio 耳机（API 31+）走的是另一个类型：漏了它会在蓝牙耳机上
                // 把声音抢回外放，直接外泄通话内容。
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                        && type == AudioDeviceInfo.TYPE_BLE_HEADSET) {
                    return true;
                }
            }
        } catch (Throwable t) {
            Log.w(TAG, "voice call headset probe failed", t);
        }
        return false;
    }

    /** 只认两个字面量；其余（含空串、大小写不同）一律当「没给」处理。 */
    private static String normalizeRoute(String raw) {
        if (ROUTE_SPEAKER.equals(raw)) return ROUTE_SPEAKER;
        if (ROUTE_EARPIECE.equals(raw)) return ROUTE_EARPIECE;
        return "";
    }

    /* ------------------------------------------------------------------ */
    /* 通知                                                                 */
    /* ------------------------------------------------------------------ */

    /**
     * 一条常驻的「正在通话」通知：带计时、不可划掉、点进去回到通话界面、带一个「挂断」。
     *
     * 重要性用 IMPORTANCE_LOW：它只是一个「通话在进行」的状态条，不该响、不该震、不该弹横幅。
     * LOW 会占一行但不打扰；IMPORTANCE_MIN 会被折进通知栏底部，反而更难看见。
     */
    private Notification buildNotification() {
        ensureChannel();

        // 点通知回到通话界面（launchMode=singleTask + SINGLE_TOP，不会重开一栈）。
        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent tap = PendingIntent.getActivity(this, REQUEST_CODE_OPEN, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        // 「挂断」走 MainActivity：它先告诉页面收尾（WS、麦克风轨道、AudioContext），
        // 再停掉本服务。直接在这里 stopSelf 会把页面留在「还在通话」的状态里。
        Intent hangup = new Intent(this, MainActivity.class);
        hangup.setAction(ACTION_HANGUP_VOICE_CALL);
        hangup.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent hangupIntent = PendingIntent.getActivity(this, REQUEST_CODE_HANGUP, hangup,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        long startedAt = callStartedAt > 0L ? callStartedAt : System.currentTimeMillis();
        return new Notification.Builder(this, CHANNEL_ID_CALL)
                .setSmallIcon(R.drawable.ic_launcher_bot)
                .setContentTitle(callTitle())
                .setContentText("点击回到通话界面")
                .setContentIntent(tap)
                .addAction(new Notification.Action.Builder(
                        R.drawable.ic_launcher_bot, "挂断", hangupIntent).build())
                .setOngoing(true)
                .setCategory(Notification.CATEGORY_CALL)
                // 计时器：通话的「已经说了多久」比「这条通知什么时候出现的」更有意义
                .setWhen(startedAt)
                .setUsesChronometer(true)
                .setShowWhen(true)
                .setOnlyAlertOnce(true)
                .setVisibility(Notification.VISIBILITY_PRIVATE)
                .build();
    }

    private String callTitle() {
        return agentName.isEmpty() ? "正在语音通话" : "正在与 " + agentName + " 通话";
    }

    private void ensureChannel() {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm == null) return;
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID_CALL, CHANNEL_NAME_CALL, NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("通话进行中让应用保持运行；挂断后自动消失");
        channel.setSound(null, null);
        channel.enableVibration(false);
        channel.setShowBadge(false);
        // 锁屏上只显示「正在与 xxx 通话」，不显示内容（这里本来也没有内容）
        channel.setLockscreenVisibility(Notification.VISIBILITY_PRIVATE);
        // 同 ID 重复建是幂等的：只会更新，不会覆盖用户后来改过的设置。
        nm.createNotificationChannel(channel);
    }
}
