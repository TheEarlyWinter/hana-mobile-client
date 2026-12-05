package com.hanamobile.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.util.Log;

/**
 * 只干一件事的空服务：在「一轮回复还没跑完」这段时间里，让这个进程被系统当成活跃进程。
 *
 * 为什么需要它：ColorOS（OPPO/OnePlus）的 OplusHansManager 在 App 切到后台约 20 秒后冻结
 * 整个进程——不是冻 WebView，是所有线程一起停。MainActivity 里 turn watch 的 Handler 计时器
 * 就挂在这条被冻住的线程上，于是「回复完成」通知在长任务上永远发不出来（实测 22:02:59 freeze，
 * 之后没有一次 tick）。前台服务是目前唯一不用额外权限、又确实能挡住这类冻结的钩子。
 *
 * 为什么不把 tick/round/arm/disarm 搬进来：那套状态机的参照物（谁在盯、盯的是哪个会话、
 * 第几拍了）全在 Activity 里，页面也是跟 Activity 讲话的。搬进来只会多一份要对齐的状态。
 * 这里只负责活着，判断留在原处——所以这个服务起不来或被杀，行为也只是退回「纯 Handler 轮询」。
 */
public class TurnWatchService extends Service {

    private static final String TAG = "HanaMobile";

    /**
     * 独立通道。保活提示是「一直在那儿的噪音」，完成通知是「值得看一眼的事」，
     * 两者混一个通道就必然互相拖累（用户嫌烦关掉保活，完成通知也跟着哑了）。
     */
    public static final String CHANNEL_ID_WATCH = "hana_turn_watch";
    private static final CharSequence CHANNEL_NAME_WATCH = "生成中保活";
    /**
     * 和完成通知的 NOTIFICATION_ID_TURN（0x48414E41）错开：
     * ID 撞上就是两条通知互相覆盖，保活那条会把真正的「回复已完成」顶掉。
     */
    private static final int NOTIFICATION_ID_WATCH = 0x48414E42;

    /**
     * 兜底时长比 MainActivity 的 TURN_WATCH_MAX_MS（10 分钟）多一分钟：
     * 那边每 arm 一次就重置计时，正常收尾根本走不到这里。这条只在「Activity 先没了」
     * （被系统回收、用户从最近任务里划掉）时生效——那时盯着它的 Handler 已经随 Activity
     * 一起清空，没人再会来 stopService，服务不自己收手就永远挂着一条假消息。
     */
    private static final long SERVICE_MAX_MS = 11 * 60 * 1000L;

    private Handler handler;
    private Runnable expire;
    /** 已经决定退场（前台被拒、或 onDestroy 已走到）。onStartCommand 可能比 onDestroy 晚一脚，别在此时再排计时器。 */
    private boolean stopping;

    @Override
    public void onCreate() {
        super.onCreate();
        // startForegroundService 之后 5 秒内不进前台，系统直接 RemoteServiceException 崩进程。
        // 所以这里第一件事就是 startForeground：建通道、拼通知都不做 IO，留在同一句里做完。
        // 通知权限被拒也不影响这一步——API 33+ 只是不显示，服务照样算前台。
        try {
            startForeground(NOTIFICATION_ID_WATCH, buildNotification());
        } catch (Throwable t) {
            // 个别 ROM / 被策略挡住的设备会在这一步拒（类型不认、通道被删干净）。
            // 保活只是「锦上添花」：宁可这个服务自己不干，也不能把承载 WebView 的主进程带走。
            Log.w(TAG, "turn watch service start failed", t);
            stopping = true;
            stopSelf();
            return;
        }
        Log.i(TAG, "turn watch service started");
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (stopping) return START_NOT_STICKY;
        // 重复 arm 会再叫一次 startService：把兜底计时器往后推，别让上一次的计时提前收工。
        scheduleExpiry();
        // 被系统杀掉后不要自己爬起来：这一轮盯梢的参照物在 Activity 里，重启一个空服务
        // 既没人让它停，也没有要盯的会话。
        return START_NOT_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;                     // 不给任何进程绑：没有一个客户端需要跟它说话
    }

    @Override
    public void onDestroy() {
        stopping = true;
        if (handler != null && expire != null) handler.removeCallbacks(expire);
        expire = null;
        handler = null;
        // 服务停了就得把那条「正在等待」收回去：留着就是一条永远为真的假消息。
        // STOP_FOREGROUND_REMOVE 在 API 24 就有，minSdk 26 用得上，不必走那个废弃的 boolean 版。
        stopForeground(STOP_FOREGROUND_REMOVE);
        Log.i(TAG, "turn watch service stopped");
        super.onDestroy();
    }

    private void scheduleExpiry() {
        if (handler == null) handler = new Handler(Looper.getMainLooper());
        if (expire != null) handler.removeCallbacks(expire);
        expire = () -> {
            expire = null;
            Log.i(TAG, "turn watch service expired");
            stopSelf();
        };
        handler.postDelayed(expire, SERVICE_MAX_MS);
    }

    /**
     * 前台服务必须带一条通知。
     *
     * 重要性用 IMPORTANCE_LOW：它只是告诉用户「App 还在等」，不该响、不该震、不该弹横幅。
     * 通道重要性一旦建好就只能由用户调低，所以这里一开始就取最低那一档里能显示的那档（LOW 会占一行、
     * 但不打扰）；IMPORTANCE_MIN 会被折进通知栏底部，反而更难看。
     */
    private Notification buildNotification() {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm != null) {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID_WATCH, CHANNEL_NAME_WATCH, NotificationManager.IMPORTANCE_LOW);
            channel.setDescription("生成中让应用保持运行；回复跑完会另发一条提醒");
            channel.setSound(null, null);
            channel.enableVibration(false);
            channel.setShowBadge(false);
            channel.setLockscreenVisibility(Notification.VISIBILITY_SECRET);
            // 同 ID 重复建是幂等的：只会更新，不会覆盖用户后来改过的设置。
            nm.createNotificationChannel(channel);
        }

        // 点它就回到那个还在跑的会话（launchMode=singleTask + SINGLE_TOP，不会重开一栈）。
        // 请求码和完成通知错开：两个 Intent 的组成部分相同，请求码相同就会被当成同一个 PendingIntent。
        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent tap = PendingIntent.getActivity(this, 1, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        return new Notification.Builder(this, CHANNEL_ID_WATCH)
                .setSmallIcon(R.drawable.ic_launcher_bot)
                .setContentTitle("Hana 正在等待回复完成")
                .setContentText("生成结束后会另外提醒你")
                .setContentIntent(tap)
                // 允许用户划掉：API 33+ 划掉只是收起通知，服务本身照跑；
                // 老系统上系统会自己把前台通知留住，都不影响进程保活。
                .setOngoing(false)
                // 时间戳对一条长期挂着的常驻提示没有意义，还会让用户误以为是一分钟前才发生的事。
                .setShowWhen(false)
                .setOnlyAlertOnce(true)
                .build();
    }
}
