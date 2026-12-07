package com.hanamobile.app;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.DownloadManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ClipData;
import android.content.ContentValues;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.res.ColorStateList;
import android.content.res.Configuration;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.Insets;
import android.graphics.Typeface;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.InsetDrawable;
import android.graphics.drawable.RippleDrawable;
import android.graphics.drawable.StateListDrawable;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.text.InputType;
import android.util.Base64;
import android.util.Log;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewParent;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.ConsoleMessage;
import android.webkit.CookieManager;
import android.webkit.MimeTypeMap;
import android.webkit.PermissionRequest;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebBackForwardList;
import android.webkit.WebChromeClient;
import android.webkit.WebHistoryItem;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.RadioButton;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;
import android.window.OnBackInvokedDispatcher;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.nio.file.Files;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.net.ConnectException;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URI;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.net.UnknownHostException;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Set;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.atomic.AtomicInteger;

import javax.net.ssl.SSLException;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Hana Mobile —— 最薄的 Android 壳。
 *
 * WebView 直接加载网关地址（同源），所以登录 cookie、WebSocket 全都自然成立。
 *
 * 本类只做十件事：
 *   1. 加载用户选定的接入方式（本机 / USB、Tailscale、公网隧道、自定义，各自记忆一个地址），
 *      地址只能通过原生对话框修改
 *   2. 加载失败时给出可用的「接入方式」入口，而不是一个白屏
 *   3. 返回键先问网页：聊天 → 列表；网页退不动了再退历史；历史也没了就看页面标记
 *      （<meta name="hana-shell">）——是自己的页面就退出，不是（或还没查出来）就给用户
 *      一个可取消的出口，而不是直接退出、也不是直接换页
 *   4. 外部链接交给系统浏览器
 *   5. 接管 <input type="file">：拍照走相机 App，选图走系统文件选择器
 *   6. 每种接入方式可以点「测试」做一次可达性探测（连接与读取各 4 秒，不随请求发送任何凭据）
 *   7. 一轮回复跑完时弹一条本地通知（应用在前台时不弹）；页面通过 WebMessage 通道
 *      叫它做事——这条通道只认 notify / requestPermission / requestMicPermission /
 *      screen / theme / getVersion / saveImage / arm / disarm 以及语音通话那几个动作，
 *      不是通用 RPC。
 *      图片存相册也在里面（只收 base64、仅 Android 10+、有单独的长度预算）；
 *      WebView 切后台被冻结时页面报不出「回复完成」，所以它可以先把「这一轮」交给壳（arm），
 *      由壳每几秒问一次网关的回合状态（见「回合状态兜底」一节）
 *   8. 别的应用「分享」一段文字进来时把它投给页面：只收 text/plain，桥就绪之前先攒着，
 *      页面加载完、握手成功后再投（冷启动就是在页面加载完之后才投）
 *   9. 页面可以让窗口保持屏幕常亮（生成中别锁屏）；页面看不见（onPause）时无条件交还
 *  10. 闲聊语音通话：放行同源主帧的 getUserMedia（只放行录音，见 onPermissionRequest），
 *      并起一个 microphone 类型的前台服务把进程与音频语境钉住（见 VoiceCallService）
 *
 * 一条硬规矩：**不向网页注入任何 Java 对象**。addJavascriptInterface 对所有 frame 生效
 * （包括 show_card 渲染出的卡片 iframe），等于把「持久篡改开始地址」这种能力交给任意
 * 一张卡片。改地址只在原生对话框里发生，网页侧既碰不到也改不了。
 *
 * 页面确实需要原生做事时（发通知 / 保持屏幕常亮），走 WebMessageChannel：原生 createWebMessageChannel()
 * 建一对端口，postWebMessage() 把页面那一端**只投给主 frame**，且只投给 origin 相符的
 * 文档——卡片 iframe 既拿不到端口，也冒充不了来源。见本文后面的「JS → 原生通道」一节。
 *
 * 另外两件只给排错用的事：debuggable 构建里打开 WebView 调试端口（chrome://inspect / CDP，
 * 见 scripts/devtools/），以及把所有构建的页面 console 转发到 logcat 的 HanaWebConsole。
 */
public class MainActivity extends Activity {

    private static final String TAG = "HanaMobile";
    /** 页面 console 的 tag：和壳自己的日志分开，adb logcat -s HanaWebConsole 就只看页面。 */
    private static final String TAG_CONSOLE = "HanaWebConsole";
    /** console 单条日志的截断长度：logcat 单行本来也只留 4KB，再长只会被静默吃掉。 */
    private static final int CONSOLE_MAX_CHARS = 2000;
    private static final String PREFS = "hana_mobile";
    /** 旧版只有一个全局地址键；只在迁移时读，搬完就删，之后地址只认下面四个键。 */
    private static final String KEY_URL_LEGACY = "start_url";
    /** 上次使用的接入方式，下次启动用它。 */
    private static final String KEY_LAST_MODE = "last_mode";
    private static final String KEY_URL_LOCAL = "url_local_usb";
    private static final String KEY_URL_TAILSCALE = "url_tailscale";
    private static final String KEY_URL_TUNNEL = "url_tunnel";
    private static final String KEY_URL_CUSTOM = "url_custom";

    /** 四种接入方式；数组顺序就是对话框里的顺序。 */
    private static final String MODE_LOCAL = "local_usb";
    private static final String MODE_TAILSCALE = "tailscale";
    private static final String MODE_TUNNEL = "tunnel";
    private static final String MODE_CUSTOM = "custom";
    private static final String[] MODES = {MODE_LOCAL, MODE_TAILSCALE, MODE_TUNNEL, MODE_CUSTOM};
    /** 本机 / USB 回家走 adb reverse，地址固定是回环。 */
    private static final String LOCAL_URL = "http://127.0.0.1:24000/";
    /**
     * 网关端口。本机 / USB 的语义是「adb reverse tcp:24000 把手机的 127.0.0.1:24000
     * 送到电脑上的网关」，所以这个数就是网关默认监听端口（gateway/start.ps1 的 -Port 24000）
     * 和 LOCAL_URL 里的那个端口——三处是同一个约定，换端口要一起换。
     */
    static final int GATEWAY_PORT = 24000;
    /** 自定义方式的初始值（与旧版保持一致）；全新安装走「本机 / USB」，不用它。 */
    private static final String DEFAULT_URL = "http://192.168.1.100:24000/";
    private static final String[] MODE_LABELS = {"本机 / USB", "Tailscale", "公网隧道", "自定义"};
    private static final String[] MODE_PLACEHOLDERS = {
            LOCAL_URL, "http://100.x.x.x:24000/", "https://", "http://主机:端口/"};
    private static final String[] MODE_HINTS = {
            "手机用 USB 连着电脑，先在电脑上执行 adb reverse tcp:24000 tcp:24000",
            "形如 http://100.x.x.x:24000/ 或 http://<机器名>.ts.net:24000/",
            "https:// 或 http:// 的公网地址",
            "http://主机:端口/，和以前一样自由填写"};

    /** 可达性探测只打这一个接口。 */
    private static final String PROBE_PATH = "/api/mobile/bootstrap";
    /** 探测超时：连接与读取各 4 秒。 */
    private static final int PROBE_TIMEOUT_MS = 4000;
    private static final int REQ_FILE_CHOOSER = 0x5101;
    /** 拍照临时文件最多留几个，启动时顺手清旧的。 */
    private static final int KEEP_CAPTURES = 5;
    /** 手输地址的长度上限，超出直接当手滑。 */
    private static final int MAX_URL_LENGTH = 2048;
    /** 错误页上「接入方式」用的自定义协议，只在本 WebView 内拦截，不会发给系统。 */
    private static final String SCHEME_SETUP = "hana-setup";
    /** 网页侧唯一的返回入口；必须同步返回布尔值，evaluateJavascript 才拿得到结果。 */
    private static final String JS_BACK =
            "window.HanaMobile && typeof window.HanaMobile.back === 'function'"
                    + " ? window.HanaMobile.back() : false";
    /** backAction() 的四种结果。 */
    private static final String BACK_NONE = "none";
    private static final String BACK_GO_BACK = "go_back";
    private static final String BACK_FINISH = "finish";
    private static final String BACK_ASK = "ask";
    /** 首页按返回键防误触：两次按下的最大间隔（毫秒）。 */
    private static final long BACK_EXIT_WINDOW_MS = 2000L;
    /**
     * 页面标记：只有 Hana 自己的页面（web/index.html）才带这个 meta。
     *
     * 用标记而不是「同源」判断是不是别人的页面：用户配的地址本来就指着那个域，
     * 运营商插页、隧道断在半路的纯文本照样「同源」，同源判断等于永远放行。
     * 查询脚本用 !! 统一收成布尔，evaluateJavascript 拿到的才是 "true"/"false"
     * 而不是 "null"；执行失败时回调给 null，主叫按「未知」处理。
     */
    private static final String JS_HANA_MARKER =
            "!!document.querySelector('meta[name=\"hana-shell\"]')";

    /* ---------------- 系统分享进来的文本 ---------------- */

    /** 分享正文的字符上限：超出截断，整条照收（不丢）。8000 字已经是一屏长文。 */
    private static final int SHARE_TEXT_MAX = 8000;
    /**
     * 下行 share 报文的字符上限：与页面侧 MAX_INBOUND_CHARS（16384）对齐。
     * 页面是按这个上限整条丢的，所以这边拼出来的报文也必须不超——超出就丢标题保正文。
     */
    private static final int SHARE_MESSAGE_MAX = 16384;
    /** 一次性分享文件流路径前缀（仅主文档同源 + UUID 令牌可命中，读一次即作废）。 */
    private static final String SHARE_PATH_PREFIX = "/__hana_share/";
    private static final int SHARE_MAX_FILES = 10;
    private static final int SHARE_MAX_PENDING = 4;
    private static final long SHARE_IMAGE_MAX_BYTES = 25L * 1024L * 1024L;
    private static final long SHARE_DOC_MAX_BYTES = 50L * 1024L * 1024L;
    private static final long SHARE_BATCH_MAX_BYTES = 150L * 1024L * 1024L;
    private static final long SHARE_TTL_MS = 5L * 60L * 1000L;
    private static final String SHARE_OWN_FILE_AUTHORITY = "com.hanamobile.app.files";

    /* ---------------- 回合完成通知 ---------------- */

    /** 通知通道 ID：建一次就够；重要性一旦被调低就再也调不回来，所以只用默认档。 */
    private static final String CHANNEL_ID_TURNS = "hana_turn_done_v2";
    /**
     * 已经用掉的旧渠道 id。
     *
     * 渠道重要性只能调低不能调高：建过 DEFAULT 档的 hana_turn_done 后再改 HIGH
     * 是无效的（系统保留原设置）。只能换新 id，旧的在建新渠道时一并删掉。
     */
    private static final String CHANNEL_ID_TURNS_LEGACY = "hana_turn_done";
    private static final CharSequence CHANNEL_NAME_TURNS = "任务完成提醒";
    /** 固定通知 ID：一次只留一条「回复完成」，连着跑完两轮也不会堆成一列。 */
    private static final int NOTIFICATION_ID_TURN = 0x48414E41;
    /** 通知 extra：点开「回复已完成」通知时，告诉壳这一轮属于哪个会话。 */
    private static final String EXTRA_OPEN_SESSION = "hana.openSession";
    private static final String EXTRA_OPEN_PATH = "hana.openPath";
    /** 通知标题 / 正文的字符上限：锁屏上只看得见一两行，再长也显示不出来。 */
    private static final int NOTIFICATION_TITLE_MAX = 64;
    private static final int NOTIFICATION_BODY_MAX = 160;
    /** 系统权限请求码；onRequestPermissionsResult 只认这一个。 */
    private static final int REQ_POST_NOTIFICATIONS = 0x6204;
    /**
     * 录音权限的请求码。与通知权限的请求码分开：系统回调只带这一个整数，
     * 两条权限的结论绝不能串用（通知被拒不等于麦克风被拒，反之亦然）。
     */
    private static final int REQ_RECORD_AUDIO = 0x6205;
    /** 「已经问过一次」的标记：用户拒了就不再反复弹（在系统设置里批准后仍然按 granted 回答）。 */
    private static final String KEY_NOTIF_PERM_ASKED = "notif_perm_asked";
    private static final String PERM_GRANTED = "granted";
    private static final String PERM_DENIED = "denied";
    private static final String PERM_UNSUPPORTED = "unsupported";

    /* ---------------- 回合状态兜底（WebView 被冻结时也要报一声） ---------------- */

    /** 网关的回合状态端点；和 gateway/turn-state.mjs 里的 TURN_STATE_PATH 同一个约定。 */
    private static final String TURN_STATE_PATH = "/gw/turn-state";
    /**
     * 多久问一次网关。页面切后台后每隔这么长时间查一拍：一轮回复通常几十秒，
     * 5 秒既不至于晚太多，也不会把网关日志灌满。
     */
    private static final long TURN_WATCH_INTERVAL_MS = 5000L;
    /**
     * 第一拍晚一点：页面刚发出消息时，那一帧可能还在路上，
     * 立刻问会拿到「没在跑」，于是这一轮就永远等不到「跑完」了。
     */
    private static final long TURN_WATCH_FIRST_DELAY_MS = 2000L;
    /** 盯梢最长盯这么久：页面忘了 disarm（被杀、卡死）时不能永远问下去。 */
    private static final long TURN_WATCH_MAX_MS = 10 * 60 * 1000L;
    /** 单次查询超时：本机回环 / 隧道卡住时只丢这一拍，不拖住下一拍。 */
    private static final int TURN_WATCH_TIMEOUT_MS = 4000;
    /**
     * 同时在飞的轮询上限。
     *
     * 正常情况下一拍（4 秒超时）总在下一拍（5 秒）之前回来，根本到不了这里。
     * 只有「连接不返回、连超时都不生效」那种极端情形才会堆线程，封在 2 个。
     */
    private static final int TURN_WATCH_MAX_INFLIGHT = 2;
    /** 会话标识（id 或会话路径）的字符上限：和页面侧 TURN_SESSION_MAX 对齐。 */
    private static final int TURN_WATCH_SESSION_MAX = 512;
    /** 查询响应只应有几十字节；超了就不认（不把垃圾往内存里搬）。 */
    private static final int TURN_WATCH_BODY_MAX = 4096;
    /** 后台盯梢退避阈值：30 秒内每拍查，30~120 秒每 2 拍查，120 秒以上每 3 拍查。 */
    private static final long TURN_WATCH_FAST_WINDOW_MS = 30_000L;
    private static final long TURN_WATCH_MEDIUM_WINDOW_MS = 120_000L;

    /* ---------------- 诊断：独立心跳线程（仅 debuggable 包） ---------------- */

    /**
     * 心跳间隔：10 秒一跳。
     *
     * 主线程的 tick 是 5 秒一拍，这里故意更稀：诊断要回答的是「主线程是不是整个停了」，
     * 不需要跟 tick 同频，也不该让 logcat 被心跳淹掉。
     */
    private static final long DIAG_HEARTBEAT_INTERVAL_MS = 10 * 1000L;
    /** 主线程超过这么久没有进展，就从心跳线程抓一次主 Looper 线程的状态与栈。 */
    private static final long DIAG_STALL_MS = 15 * 1000L;
    /** 每轮最多抓这么多次栈：同一个阻塞点抄三遍已经够定位，再多只是刷屏。 */
    private static final int DIAG_MAX_STACK_DUMPS = 3;
    /** 单次栈深上限：主线程的深栈能到几百帧，前 40 帧足够看出卡在哪。 */
    private static final int DIAG_MAX_FRAMES = 40;

    /* ---------------- JS → 原生通道（WebMessage） ---------------- */

    /** 通道协议版本；不一致的消息直接丢。 */
    private static final int BRIDGE_PROTOCOL_VERSION = 1;
    /** 单条消息的字符上限：通知标题/正文加起来也就几十个字，超长一律当异常。 */
    private static final int BRIDGE_MAX_CHARS = 2048;
    /**
     * saveImage 的单独预算。图片只能以 base64 进来，9MB 的图正好 12MB 字符。
     * 这个额度不放开给其他动作——为了一个大动作把整条通道放宽，等于白送一个内存压力测试接口。
     * 与页面侧 SAVE_IMAGE_MAX_CHARS（13 * 1024 * 1024）对齐。
     */
    private static final int BRIDGE_SAVE_IMAGE_MAX_CHARS = 13 * 1024 * 1024;
    /** shareText 允许 8000 字及 JSON 转义余量（与下行 SHARE_TEXT_MAX 一致）。 */
    private static final int BRIDGE_SHARE_TEXT_MAX_CHARS = 16384;
    /** saveTextFile 的单独预算：单条/整段 Markdown 最大 2MB UTF-8 + JSON 包装。 */
    private static final int BRIDGE_SAVE_TEXT_MAX_CHARS = 2 * 1024 * 1024 + 4096;
    private static final int SAVE_TEXT_MAX_BYTES = 2 * 1024 * 1024;
    /**
     * 大报文只看开头这么多字符来认动作。我们在页面侧拼的报文里 action 就在最前面几个字段，
     * 绝不能为了看一眼 action 就去解析十几 MB 的 JSON。
     */
    private static final int BRIDGE_ACTION_PEEK_CHARS = 256;
    /** 解码后的图片字节上限，与 web/image-save.js 的 MAX_SAVED_IMAGE_BYTES 对齐。 */
    private static final int SAVE_IMAGE_MAX_BYTES = 9 * 1024 * 1024;
    /** 文件名主体的字符上限（不含扩展名）：超长名字在部分 ROM 上会被整条丢掉。 */
    private static final int SAVE_IMAGE_NAME_MAX = 60;
    /** 相册里的子目录名（Android 10+ 才支持 RELATIVE_PATH，靠系统分区存储写入）。 */
    private static final String SAVE_IMAGE_ALBUM = "Hana";

    /**
     * 壳的底色。必须和 web 的 --bg 对齐，否则深色下能在系统栏边缘看到一道色差：
     * 浅色 #F8F4ED 就是 --bg 的值（也是 theme.js 里 THEME_META_COLORS.light），
     * 深色 #171310 就是 dark.css 的 --bg / --bg-rgb: 23,19,16。
     */
    private static final int THEME_LIGHT_BG = 0xFFF8F4ED;
    private static final int THEME_DARK_BG = 0xFF171310;
    private static final int DIALOG_LIGHT_BG = 0xFFF8F4ED;
    private static final int DIALOG_DARK_BG = 0xFF1C1917;
    private static final int DIALOG_LIGHT_ACCENT = 0xFF4B6B7C;
    private static final int DIALOG_DARK_ACCENT = 0xFF7CA3B8;
    private static final float DIALOG_CORNER_RADIUS_DP = 22f;
    /**
     * 要页面回 hello 的原因：onPageFinished 可能早于页面模块脚本挂上监听，
     * 递一次端口可能落空。按这组间隔重投，总共约 2.4 秒，收到 hello 就停。
     */
    private static final long[] BRIDGE_RETRY_MS = {0L, 400L, 1200L, 2400L};
    /** 递端口时说的那一句话：页面只靠这个指纹认我们的握手（窗口上还有卡片的消息）。 */
    private static final String BRIDGE_HELLO = "{\"v\":1,\"bridge\":\"hana-native\",\"max\":2048}";

    private WebView web;
    private String startUrl;
    /** 当前接入方式，决定启动地址和对话框的初始选中项。 */
    private String currentMode = MODE_LOCAL;
    private SharedPreferences prefs;
    private AlertDialog urlDialog;
    /** 连按「测试」时只认最后一次探测的结果。 */
    private int probeSeq;
    /** 连按返回时只认最后一次询问的结果。 */
    private int backSeq;
    /** 上一次触发可退出返回的时刻（elapsedRealtime），-1 表示尚未按过或已复位。 */
    private long lastBackExitPressedAt = -1L;
    private Toast backExitToast;
    /** 网页最近报告的深浅色（null 表示尚未收到页面主题，按系统深色模式兜底）。 */
    private Boolean pageThemeDark;
    /** 当前停在错误页；这时的返回键走退出确认，别在「失败页 ↔ 错误页」之间打转。 */
    private boolean errorPageShown;
    /**
     * 当前页面是不是 Hana 自己的页面：true / false 是查到的结论，null 是「还没查完 / 查不到」。
     *
     * 三态：只有 true 才能不经提醒直接退出；false 和 null 都给可取消的对话框。
     * null 不能当成「别人的页面」直接处理掉——刚导航过去就按返回时它就是 null。
     */
    private Boolean pageIsHana;
    /** 主帧导航序号；onPageFinished 的标记查询结果只对发起它的那次导航有效。 */
    private int pageMarkSeq;
    /** 「这个页面不是 Hana 的页面」对话框；同一时刻只开一层。 */
    private AlertDialog foreignPageDialog;

    private ValueCallback<Uri[]> fileCallback;
    private final FileChooserState fileChooserState = new FileChooserState();
    private ArrayList<String> pendingAcceptTypes;
    private Uri cameraUri;

    /** 通知通道建过没有（API 26+ 重复建是幂等的，这里只是少一次系统调用）。 */
    private boolean notificationChannelReady;
    /** 前台标志：onResume / onPause 维护。前台且有焦点时不发系统通知。 */
    private boolean activityResumed;
    /** 窗口焦点：onWindowFocusChanged 维护（拉下通知栏 / 弹系统对话框时都算没焦点）。 */
    private boolean windowFocused;
    private static final class PendingShare {
        final ArrayList<StagedShareMeta> files = new ArrayList<>();
        final String text;
        final String title;

        PendingShare(String text, String title) {
            this.text = text;
            this.title = title;
        }
    }

    /** 排队和投递只在主线程；provider 查询和文件复制在串行工作线程。 */
    private final ExecutorService shareWorker = Executors.newSingleThreadExecutor();
    /** 下载文件名冲突判定的后台线程：查 DownloadManager 全表 + 逐个 File.exists 都是同步 IO。 */
    private final ExecutorService downloadNameWorker = Executors.newSingleThreadExecutor();
    private final ArrayDeque<PendingShare> pendingShares = new ArrayDeque<>();
    private int outstandingShares;
    private final ConcurrentHashMap<String, StagedShareBlob> shareBlobs = new ConcurrentHashMap<>();
    private volatile String shareInterceptOrigin;
    /** 待投递的「点通知进会话」坐标；两个都空串表示没有待投递内容（桥没就绪就一直留着）。 */
    private String pendingOpenSession = "";
    private String pendingOpenPath = "";
    /** 系统栏 / 挖孔真实安全区（dp）；edge-to-edge 下部分 WebView 的 env() 恒为 0，由原生桥兜底。 */
    private double safeInsetTopDp = 0.0;
    private double safeInsetBottomDp = 0.0;
    private boolean hasSafeInsets = false;
    /** 原生这一端的消息端口；null 表示页面还没接过（或已失效）。 */
    private WebMessagePort bridgePort;
    /** 页面回了 hello：握手完成，剩下的重投全部停掉。 */
    private boolean bridgeAcked;
    /** 握手的轮次：页面换了 / 已握手成功，旧的定时重投自动作废。 */
    private int bridgeRound;
    /** 在等结果的权限请求：回给哪个端口、用哪个请求 id。 */
    private WebMessagePort permissionPort;
    private String permissionRequestId;
    /**
     * 在等系统录音权限框的那一条 WebView 请求（onPermissionRequest 暂存的那条）。
     * 单飞：系统同时只认一个权限框，挂两条就有一条永远等不到回调。
     */
    private PermissionRequest pendingWebPermissionRequest;
    /** 在等系统录音权限框的原生桥请求：回给哪个端口、用哪个请求 id（与通知权限那两条独立）。 */
    private WebMessagePort micPermissionPort;
    private String micPermissionRequestId;
    /** 页面报的「正在通话」。服务是否真起来由系统决定，这里只表示页面期望的状态。 */
    private boolean voiceCallActive;
    /** 通话名（助手名）与当前路由：只用来拼通知、转发路由切换。 */
    private String voiceCallAgentName = "";
    private String voiceCallRoute = VoiceCallService.ROUTE_SPEAKER;
    /** 这一通是不是替页面把屏幕常亮打开了（挂断时只关自己打开的那一次）。 */
    /** 页面自己要的常亮（生成中）。与通话的常亮分开记：两边各自撤，互不覆盖。 */
    private boolean screenKeptOnByPage;

    /**
     * 音频焦点回调。VoiceCallService 只持 WeakReference，强引用必须由这里拿住：
     * 以前是注册时现场 new 一个 lambda，注册完就没人引用它了，一次 GC 之后
     * 「焦点丢了」再也报不到页面——用户看到的是「来电了但通话还在出声」。
     */
    private final VoiceCallService.AudioFocusListener voiceCallFocusListener =
            permanent -> runOnUiThread(() -> postVoiceCallAudioFocusLost(permanent));

    private boolean voiceCallKeptScreenOn;
    /** 重投端口用的定时器；Activity 销毁时清掉。 */
    private Handler bridgeHandler;

    /** 正在盯的会话 id；空串表示页面只给了会话路径。 */
    private String turnWatchSession;
    /** 同一个会话的另一个坐标（会话路径）；空串表示没有。 */
    private String turnWatchPath = "";
    /** 兜底通知的标题（助手名），arm 时由页面给。 */
    private String turnWatchTitle = "";
    /** 本轮盯梢的起点（elapsedRealtime），用来看 10 分钟上限。 */
    private long turnWatchStartedAt;
    /**
     * 是不是已经看见过「在跑」。
     * 没看见过就不算「跑完了」：刚发出消息 / 未知会话都回 busy:false，
     * 拿它当完成会立刻误报一条。
     */
    private boolean turnWatchSawBusy;
    /**
     * 这一轮里是否已经记过一次「推断空闲」。
     * 推断空闲不再收掉盯梢，所以每 5 秒一拍会重复进入那个分支；日志只该记第一次，
     * 否则 10 分钟下来能刷一百多条一样的行。
     */
    private boolean turnWatchNotedInferred;
    /** 盯梢代次：arm / disarm 都 +1，迟到的网络回执据此作废。 */
    private int turnWatchRound;
    /**
     * 每一拍请求的单调序号（发请求时分配）与已处理到的水位。
     *
     * 为什么要这道门：每拍是先排下一拍、再发请求，而连接和读取各有 4s 超时
     * （最坏 8s > 5s 间隔），TURN_WATCH_MAX_INFLIGHT 又允许 2 个并发。慢的那拍
     * 带着「早先那一刻」的快照晚到，而 turnWatchSawBusy 已经被快的那拍置位
     * ——一个 8 秒前的 idle 就会被当成「刚跑完」，弹出一条假完成通知。
     * 序号比到达顺序可靠：只认比已处理样本更新的一拍，晚到的旧快照直接丢。
     */
    private int turnWatchSampleSeq;
    private int turnWatchAppliedSeq;
    /** 下一拍的盛行；disarm 时从 Handler 上摘掉。 */
    private Runnable turnWatchTick;
    /**
     * 保活服务是不是这一轮起的。
     * 只用来让 stopService 和日志跟上事实：没起过就别叫停，起失败的也别在日志里装作停了。
     */
    private boolean turnWatchServiceRunning;
    /** 在飞的轮询数：主线程加、worker 收尾减。只用来防止极端情形下无限堆线程。 */
    private final AtomicInteger turnWatchInFlight = new AtomicInteger();
    /** 本轮已触发的 tick 计数（仅用于网络退避；主线程 5s 诊断节拍保持不变）。 */
    private int turnWatchPollTicks;
    /** 复用后台轮询线程池，避免每次 tick 新建线程并配合 HTTPS keep-alive 连接池。 */
    private final ExecutorService turnWatchExecutor = Executors.newFixedThreadPool(
            TURN_WATCH_MAX_INFLIGHT,
            r -> {
                Thread t = new Thread(r, "hana-turn-watch");
                t.setDaemon(true);
                return t;
            });
    /**
     * 这一轮盯梢用的 cookie，arm 时在主线程读一次。
     *
     * 为什么不每次轮询都现读：getCookie 是同步 IPC，系统限制后台应用时
     * 能阻塞很久（真机撞过：一卡就是两分钟，整个 tick 链跟着停摆）。
     * arm 发生在用户刚发完消息、App 在前台，读它不会卡；一轮盯梢最长 10 分钟，
     * cookie 即使中途换了，401 也会让这一轮 disarm、下一轮重读。
     */
    private String turnWatchCookie = "";

    /**
     * 这一轮盯梢绑定的站点（scheme://host:port），和 cookie 一起在 arm 时快照。
     *
     * 为什么不能每次轮询现算 originOf(startUrl)：切站只改 startUrl，而 cookie 是 arm 时
     * 抓的字符串。两者若来自不同站点，这一拍就是把旧站的登录令牌送到新站主机的请求头里。
     * 请求地址与凭据必须由同一个不可变任务派生，所以 origin 跟着 cookie 一起锁进这一轮。
     */
    private String turnWatchOrigin = "";

    /**
     * 心跳线程看到的「主线程最后一次进展」时刻（elapsedRealtime）。
     * 主线程在每一拍 tick 上写，心跳线程读：跨线程，必须 volatile，否则读到的可能是旧值。
     */
    private volatile long diagLastMainProgressAt;
    /** 心跳代次：arm / disarm / 销毁都 +1；线程据此判断自己是否还该活着。 */
    private volatile int diagRound;
    /** 心跳线程本体；null 表示没在跑。重复 arm 靠它挡住第二条线程。 */
    private volatile Thread diagThread;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            // 允许内容延展到挖孔/刘海短边区域，避免 ROM 另加黑边或截断状态栏区。
            WindowManager.LayoutParams lp = getWindow().getAttributes();
            lp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            getWindow().setAttributes(lp);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            // 让 WebView 铺到系统栏后面：只有布局视口覆盖了系统栏区域，网页里的
            // env(safe-area-inset-*) 才有值，安全区才能由网页自己让位。留着 true 时
            // 安全区恒为 0，系统栏那条只能由壳补底色——「壳要知道网页主题」就是这么来的。
            getWindow().setDecorFitsSystemWindows(false);
            // 系统栏透出网页内容。Android 15+ 强制 edge-to-edge 后这两行会被忽略，
            // 保留是为了低版本不至于还画一条不透明底。
            getWindow().setStatusBarColor(Color.TRANSPARENT);
            getWindow().setNavigationBarColor(Color.TRANSPARENT);
        }

        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        migrateLegacyStartUrl(prefs);
        currentMode = normalizeMode(prefs.getString(KEY_LAST_MODE, null));
        // 存量值可能被旧版本写坏，统一过一遍校验；不合格就当没配，走对话框
        startUrl = normalizeStartUrl(rememberedUrlFor(currentMode));

        // 冷启动：从系统「分享」进来时先把文本/文件收下来。页面这时还没加载、桥也不存在，
        // 所以只存不发；等 onPageFinished 握手成功、bridgeAcked 置位后再投。
        captureSharedContent(getIntent());
        // 冷启动：点开「回复已完成」通知进来时，先把会话坐标收下来；投递时机与分享相同。
        captureOpenSessionIntent(getIntent());

        // 通知通道先建好（幂等）：之后任何一条通知都直接往里丢。
        ensureNotificationChannel();
        // 递消息端口要延迟重投，这里要一个主线程定时器。
        bridgeHandler = new Handler(Looper.getMainLooper());

        // 调试端口要在建 WebView 之前决定：端口一开，同机（USB 调试）的人就能在页面里执行任意脚本
        enableWebContentsDebugging();

        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#F7F1E7"));

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        // 锁定 WebView 的字体缩放：不锁的话它默认跟随系统「字体大小」，页面按 px 排版，
        // 字号被系统放大后行高、按钮宽度、卡片内边距全部撑破。阅读字号由 App 设置里的
        // 四档（14px / 15px / 17px / 19px，走 --chat-message-font-size）统一控制。
        // 注意：这只挡字体缩放；系统「显示大小」改的是屏幕逻辑宽度（dp），那是另一回事。
        s.setTextZoom(100);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setAllowFileAccessFromFileURLs(false);
        s.setAllowUniversalAccessFromFileURLs(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);

        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        cm.setAcceptThirdPartyCookies(web, false);

        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                WebResourceResponse shared = interceptSharedBlobRequest(request);
                if (shared != null) return shared;
                return super.shouldInterceptRequest(view, request);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
                // setup 协议：错误页主帧，或同源页面里的用户手势。
                // 后者是为了正常连线时也能从侧边栏切接入方式；跨源页无论如何不给开。
                if (SCHEME_SETUP.equals(scheme)) {
                    boolean trusted = request.isForMainFrame()
                            && (errorPageShown || (request.hasGesture() && sameOrigin(view.getUrl(), startUrl)));
                    if (trusted) promptForStartUrl(null, null);
                    return true;
                }
                if (sameOrigin(uri.toString(), startUrl)) return false;
                // 跨源子帧不能导航，也不能借壳打开系统应用。
                if (!request.isForMainFrame()) return true;
                // 顶层外链仅允许用户手势发起的安全 HTTP(S) URL。
                if (!request.hasGesture() || !isSafeHttpUrl(uri.toString())) return true;
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri));
                } catch (Exception e) {
                    Log.w(TAG, "cannot open externally: " + uri.getScheme() + "://" + uri.getHost(), e);
                }
                return true;
            }

            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                // 主帧开始加载（此回调只报主帧）：旧结论立即作废，查完之前一律是「未知」
                pageMarkSeq += 1;
                pageIsHana = null;
                resetBackExitConfirm();
                // 主文档要换了：页面里的通话对象随旧文档一起没了。
                // 不收服务就是「麦克风被一个已经不存在的通话占着」，通知栏那条也点不出东西；
                // 不清常亮则新页面会在一个没人说话的情况下把屏幕钉亮。
                if (voiceCallActive || voiceCallKeptScreenOn) {
                    Log.i(TAG, "page reloaded during voice call: stopping call service");
                    handleVoiceCallStop();
                }
                // 文档要换了，原生这一端的端口跟着作废，旧的重投也别再跑。
                resetNativeBridge();
                // 主文档被导航到别的站点（用户点外链、错误页、壳外跳转）：这一轮盯的对象已经不在
                // 这个站上，收掉它，别让它在旧站上一直问到 10 分钟上限。
                // 切站走的 startWithUrl 已经先 disarm 过，这里补的是不经过那条路的主帧导航。
                String watchedOrigin = turnWatchOrigin;
                if (!watchedOrigin.isEmpty()) {
                    String pageOrigin = originOf(url);
                    if (pageOrigin != null && !watchedOrigin.equals(pageOrigin)) {
                        disarmTurnWatch("page origin changed");
                    }
                }
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                final int seq = pageMarkSeq;
                try {
                    view.evaluateJavascript(JS_HANA_MARKER, (value) -> {
                        if (seq != pageMarkSeq) return;   // 期间又导航过了，这次结果作废
                        if ("true".equals(value)) {
                            pageIsHana = Boolean.TRUE;
                        } else if ("false".equals(value)) {
                            pageIsHana = Boolean.FALSE;
                        }                                     // 其余（null / 执行失败）保持未知
                    });
                } catch (Exception e) {
                    Log.w(TAG, "page marker probe failed");
                }
                // 页面（主 frame）加载完了：递一个原生消息端口，页面侧等它最多 3 秒。
                beginBridgeHandshake();
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (!request.isForMainFrame()) return;
                String url = startUrl == null ? "" : startUrl;
                Log.w(TAG, "main frame failed: " + redactUrlForLog(url));
                // 连不上正是要改地址的时候：错误页带入口，同时把对话框弹出来
                showErrorPage(url);
                promptForStartUrl(url.isEmpty() ? null : "连不上 " + url, url.isEmpty() ? null : url);
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                // 绝不放行不受信证书：先无条件 cancel，避免系统静默取消后卡成空白屏。
                if (handler != null) handler.cancel();
                String failedUrl = error == null ? null : error.getUrl();
                String current = startUrl == null ? "" : startUrl;
                // 仅当失败来源与主入口同源（或无法取得 URL 时）接管，避免跨源子资源证书失败顶掉主页面。
                boolean isMainTarget = failedUrl == null || failedUrl.isEmpty() || sameOrigin(failedUrl, current);
                if (!isMainTarget) return;
                String displayUrl = current.isEmpty() ? (failedUrl == null ? "" : failedUrl) : current;
                Log.w(TAG, "main frame SSL error: " + redactUrlForLog(displayUrl));
                showSslErrorPage(displayUrl);
                promptForStartUrl(
                        displayUrl.isEmpty() ? "HTTPS 证书不受信任" : "HTTPS 证书不受信任：" + displayUrl,
                        displayUrl.isEmpty() ? null : displayUrl);
            }
        });

        web.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) ->
                handleDownloadStart(url, userAgent, contentDisposition, mimeType));

        // WebView 的回调不提供发起 file input 的 frame；只校验当前顶层来源，通过后直接进系统选择器。
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(PermissionRequest request) {
                // getUserMedia 的唯一入口：四道检查（顶层同源 / 发起帧同源 / 只有录音 / 未在错误页）
                // 全过才可能放行，其余一律 deny。见 handleWebPermissionRequest。
                handleWebPermissionRequest(request);
            }

            @Override
            public boolean onConsoleMessage(ConsoleMessage message) {
                // 纯日志，不暴露任何端口，所以 release 构建也开着：出事时至少有一条线可查。
                if (message == null) return false;
                Log.println(consoleLogPriority(message.messageLevel()), TAG_CONSOLE, formatConsoleMessage(message));
                return true;
            }

            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (callback == null) return true;
                // A 的 picker 仍在等待时，B 只能被拒绝，绝不能替换 A 的 callback/state。
                if (fileCallback != null || fileChooserState.isBusy()) {
                    callback.onReceiveValue(null);
                    return true;
                }
                if (errorPageShown || !sameOrigin(view.getUrl(), startUrl)) {
                    callback.onReceiveValue(null);
                    Toast.makeText(MainActivity.this, "仅允许从当前同源页面选择文件", Toast.LENGTH_LONG).show();
                    return true;
                }

                String[] rawAcceptTypes = params == null ? null : params.getAcceptTypes();
                ArrayList<String> acceptedTypes = resolveAcceptTypes(rawAcceptTypes);
                if (acceptedTypes == null) {
                    callback.onReceiveValue(null);
                    Toast.makeText(MainActivity.this, "页面请求的文件类型无效", Toast.LENGTH_LONG).show();
                    return true;
                }
                if (!fileChooserState.begin(startUrl)) {
                    callback.onReceiveValue(null);
                    return true;
                }

                cameraUri = null;
                fileCallback = callback;
                pendingAcceptTypes = new ArrayList<>(acceptedTypes);
                launchFileChooser(params, acceptedTypes);
                return true;
            }
        });

        setContentView(web);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            View contentView = findViewById(android.R.id.content);
            if (contentView != null) {
                contentView.setOnApplyWindowInsetsListener((v, insets) -> {
                    int[] px = InsetsReaderR.readSystemCutoutAndIme(insets);
                    int imeBottom = Math.max(0, px[2]);
                    // Edge-to-edge 会令 adjustResize 失效：软键盘高度由内容容器 bottom padding 承接，
                    // 键盘关闭时归零保持底边穿透。
                    if (v.getPaddingBottom() != imeBottom) {
                        v.setPadding(0, 0, 0, imeBottom);
                    }
                    float density = getResources().getDisplayMetrics().density;
                    if (density <= 0f) density = 1f;
                    double topDp = clampSafeInsetDp(px[0] / (double) density);
                    // 键盘顶起时 WebView 底边已在键盘上沿，不再重复叠加导航栏底距。
                    double bottomDp = imeBottom > 0 ? 0.0 : clampSafeInsetDp(px[1] / (double) density);
                    boolean changed = !hasSafeInsets
                            || Math.abs(topDp - safeInsetTopDp) >= 0.01
                            || Math.abs(bottomDp - safeInsetBottomDp) >= 0.01;
                    safeInsetTopDp = topDp;
                    safeInsetBottomDp = bottomDp;
                    hasSafeInsets = true;
                    if (changed) deliverSafeAreaInsets();
                    return InsetsReaderR.withoutIme(insets);
                });
                contentView.requestApplyInsets();
            }
        }
        installBackDispatcher();

        if (startUrl == null) {
            // 没配过 / 配坏了：先给一张能改地址的错误页，再把对话框弹出来；取消也不会白屏
            showErrorPage(null);
            promptForStartUrl(null, null);
        } else {
            web.loadUrl(startUrl);
        }

        Log.i(TAG, "started with " + redactUrlForLog(startUrl));
    }

    /**
     * 应用已经在后台 / 已在前台时又来一条分享（launchMode=singleTask，不会重开 Activity）。
     *
     * 两种时候都要接：桥已经就绪就立即投，没就绪（页面正在重载 / 还没握手）就只存着。
     */
    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);              // 让 getIntent() 与最近一次进来的内容一致
        // 通知栏「挂断」：这个 Intent 是 VoiceCallService 那条通知动作带回来的，
        // 要先告诉页面收尾，不能只把服务停掉（否则页面会停在「还在通话」）。
        if (intent != null && VoiceCallService.ACTION_HANGUP_VOICE_CALL.equals(intent.getAction())) {
            handleVoiceCallHangup();
        }
        captureSharedContent(intent);
        captureOpenSessionIntent(intent);
        deliverPendingShare();          // 已就绪的批次不用等页面重载
        deliverPendingOpenSession();
    }

    /* ------------------------------------------------------------------ */
    /* 排错：调试端口与页面 console                                        */
    /* ------------------------------------------------------------------ */

    /**
     * 只在 debuggable 构建里打开 WebView 调试端口（chrome://inspect、CDP）。
     *
     * 判断依据是系统实际安装的这个包的 FLAG_DEBUGGABLE，不看版本号也不看 BuildConfig：
     * release 包里这段代码仍然在，但分支永远不会进，端口不会监听。端口一开，能碰到
     * 这台机器（USB 调试 / 同机 adb）的人就可以在页面里执行任意脚本。
     *
     * 构建侧对应 android/build.ps1 的 -Debuggable（默认不开）。
     */
    private void enableWebContentsDebugging() {
        boolean debuggable = (getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        if (!debuggable) {
            Log.i(TAG, "WebView 调试端口未开启（release 构建）");
            return;
        }
        try {
            WebView.setWebContentsDebuggingEnabled(true);
            Log.i(TAG, "WebView 调试端口已开启（debuggable 构建）");
        } catch (Throwable t) {
            // 极端机型上 WebView 提供者不认这个开关；不能因此起不了壳
            Log.w(TAG, "WebView 调试端口开启失败", t);
        }
    }

    /**
     * 一条 console 日志 = 一行：[level] message @file:line。
     *
     * 会在 release 包里也打到 logcat，所以这里只放行页面自己的内容：sourceId 里的 ?query 与
     * #fragment 整段切掉（用户完全可能把 token 放在那里），换行折成 ⏎ 保持单行，超长截断。
     */
    static String formatConsoleMessage(ConsoleMessage message) {
        String level = consoleLevelName(message.messageLevel());
        String text = message.message() == null ? "" : message.message();
        text = text.replace("\r\n", "\n").replace('\r', '\n').replace("\n", " ⏎ ");
        if (text.length() > CONSOLE_MAX_CHARS) {
            text = text.substring(0, CONSOLE_MAX_CHARS) + "…(截断，全文 " + text.length() + " 字)";
        }

        String source = message.sourceId() == null ? "" : message.sourceId();
        int cut = source.indexOf('?');
        if (cut >= 0) source = source.substring(0, cut);
        cut = source.indexOf('#');
        if (cut >= 0) source = source.substring(0, cut);
        if (source.isEmpty()) source = "(unknown)";

        return "[" + level + "] " + text + " @" + source + ":" + message.lineNumber();
    }

    /** console 级别转成日志里的小写名字；未知级别当 log。 */
    private static String consoleLevelName(ConsoleMessage.MessageLevel level) {
        if (level == null) return "log";
        switch (level) {
            case TIP: return "tip";
            case LOG: return "log";
            case WARNING: return "warn";
            case ERROR: return "error";
            case DEBUG: return "debug";
            default: return "log";
        }
    }

    /** 让 `adb logcat *:W` 这类过滤也留得住页面报错，而不是全落到 INFO。 */
    private static int consoleLogPriority(ConsoleMessage.MessageLevel level) {
        if (level == null) return Log.INFO;
        switch (level) {
            case ERROR: return Log.ERROR;
            case WARNING: return Log.WARN;
            case DEBUG: return Log.DEBUG;
            default: return Log.INFO;
        }
    }

    /* ------------------------------------------------------------------ */
    /* 接入方式：只有原生对话框能改开始地址                                 */
    /* ------------------------------------------------------------------ */

    /**
     * 连不上时给一张纸色错误页，带「接入方式」按钮。
     *
     * 页面里只有静态 HTML，没有脚本；按钮只是导航到自定义协议，由
     * shouldOverrideUrlLoading 拦下来弹原生对话框。这样「改地址」这条路上
     * 没有任何网页代码够得到的原生接口。
     */
    private void showErrorPage(String url) {
        String shown = (url == null || url.isEmpty()) ? "还没选好接入方式" : url;
        renderSetupPage("连不上", shown);
    }

    /** HTTPS 证书校验失败时给一张明确提示页，保留「接入方式」入口而不静默白屏。 */
    private void showSslErrorPage(String url) {
        String shown = (url == null || url.isEmpty()) ? "HTTPS 证书不受信任" : url;
        renderSetupPage("证书不受信任", shown);
    }

    private boolean isSystemNightMode() {
        int nightMode = getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
        return nightMode == Configuration.UI_MODE_NIGHT_YES;
    }

    private boolean isDarkTheme() {
        return pageThemeDark != null ? pageThemeDark : isSystemNightMode();
    }

    private static int dialogThemeRes(boolean dark) {
        return dark ? R.style.HanaDialogDark : R.style.HanaDialogLight;
    }

    private static GradientDrawable roundedRectDrawable(int fillColor, int strokeColor,
                                                        int strokeWidthPx, float radiusPx) {
        GradientDrawable d = new GradientDrawable();
        d.setShape(GradientDrawable.RECTANGLE);
        d.setColor(fillColor);
        d.setCornerRadius(radiusPx);
        if (strokeWidthPx > 0 && strokeColor != 0) {
            d.setStroke(strokeWidthPx, strokeColor);
        }
        return d;
    }

    private static Drawable pillRippleDrawable(int fillColor, int strokeColor,
                                               int strokeWidthPx, float radiusPx, int rippleColor) {
        GradientDrawable bg = roundedRectDrawable(fillColor, strokeColor, strokeWidthPx, radiusPx);
        GradientDrawable mask = roundedRectDrawable(Color.WHITE, 0, 0, radiusPx);
        return new RippleDrawable(ColorStateList.valueOf(rippleColor), bg, mask);
    }

    private Drawable inputFieldBackground(DialogPalette palette, float density) {
        int strokeNormal = Math.max(1, Math.round(density));
        int strokeFocused = Math.max(2, Math.round(density * 1.5f));
        float radius = 12f * density;
        StateListDrawable states = new StateListDrawable();
        states.addState(
                new int[]{android.R.attr.state_focused},
                roundedRectDrawable(palette.inputBg, palette.accent, strokeFocused, radius));
        states.addState(
                new int[]{},
                roundedRectDrawable(palette.inputBg, palette.inputBorder, strokeNormal, radius));
        return states;
    }

    private TextView buildDialogTitleView(String title, DialogPalette palette) {
        float density = getResources().getDisplayMetrics().density;
        int padH = Math.round(density * 22);
        TextView view = new TextView(this);
        view.setText(title);
        view.setTextSize(18f);
        view.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
        view.setTextColor(palette.textPrimary);
        view.setPadding(padH, Math.round(density * 20), padH, Math.round(density * 6));
        return view;
    }

    private void applyDialogWindowSurface(AlertDialog dialog, DialogPalette palette) {
        Window window = dialog.getWindow();
        if (window == null) return;
        float density = getResources().getDisplayMetrics().density;
        int stroke = Math.max(1, Math.round(density));
        GradientDrawable cardBg = roundedRectDrawable(
                palette.bg, palette.border, stroke, DIALOG_CORNER_RADIUS_DP * density);
        int inset = Math.round(density * 16);
        window.setBackgroundDrawable(new InsetDrawable(cardBg, inset, inset, inset, inset));
        window.addFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
        window.setDimAmount(palette.dark ? 0.56f : 0.40f);
    }

    private void styleDialogActionButtons(AlertDialog dialog, DialogPalette palette, boolean filledPositive) {
        float density = getResources().getDisplayMetrics().density;
        int padH = Math.round(density * 16);
        int padV = Math.round(density * 9);
        float pillRadius = 999f * density;

        TextView msg = dialog.findViewById(android.R.id.message);
        if (msg != null) {
            msg.setTextColor(palette.textSecondary);
            msg.setLineSpacing(0f, 1.25f);
        }

        Button positive = dialog.getButton(AlertDialog.BUTTON_POSITIVE);
        if (positive != null) {
            positive.setAllCaps(false);
            positive.setStateListAnimator(null);
            positive.setElevation(0f);
            positive.setMinHeight(0);
            positive.setMinimumHeight(0);
            positive.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
            if (filledPositive) {
                positive.setMinWidth(0);
                positive.setMinimumWidth(0);
                positive.setPadding(Math.round(density * 18), padV, Math.round(density * 18), padV);
                positive.setTextColor(palette.onAccent);
                positive.setBackground(pillRippleDrawable(
                        palette.accent, 0, 0, pillRadius, palette.ripple));
                ViewGroup.LayoutParams lp = positive.getLayoutParams();
                if (lp instanceof ViewGroup.MarginLayoutParams) {
                    ((ViewGroup.MarginLayoutParams) lp).leftMargin = Math.round(density * 8);
                    positive.setLayoutParams(lp);
                }
            } else {
                positive.setPadding(padH, padV, padH, padV);
                positive.setTextColor(palette.accent);
                positive.setBackground(pillRippleDrawable(0, 0, 0, pillRadius, palette.ripple));
            }
        }

        Button negative = dialog.getButton(AlertDialog.BUTTON_NEGATIVE);
        if (negative != null) {
            negative.setAllCaps(false);
            negative.setStateListAnimator(null);
            negative.setElevation(0f);
            negative.setMinHeight(0);
            negative.setMinimumHeight(0);
            negative.setPadding(padH, padV, padH, padV);
            negative.setTextColor(palette.textSecondary);
            negative.setBackground(pillRippleDrawable(0, 0, 0, pillRadius, palette.neutralBg));
        }

        Button neutral = dialog.getButton(AlertDialog.BUTTON_NEUTRAL);
        if (neutral != null) {
            neutral.setAllCaps(false);
            neutral.setStateListAnimator(null);
            neutral.setElevation(0f);
            neutral.setMinHeight(0);
            neutral.setMinimumHeight(0);
            neutral.setPadding(padH, padV, padH, padV);
            neutral.setTextColor(palette.textSecondary);
            neutral.setBackground(pillRippleDrawable(0, 0, 0, pillRadius, palette.neutralBg));
        }
    }

    private void styleSimpleAlertDialog(AlertDialog dialog, boolean dark) {
        DialogPalette palette = new DialogPalette(dark);
        applyDialogWindowSurface(dialog, palette);
        styleDialogActionButtons(dialog, palette, false);
    }

    private static final class DialogPalette {
        final boolean dark;
        final int bg;
        final int border;
        final int rowBg;
        final int rowSelectedBg;
        final int rowSelectedBorder;
        final int inputBg;
        final int inputBorder;
        final int accent;
        final int onAccent;
        final int pillBg;
        final int pillBorder;
        final int textPrimary;
        final int textSecondary;
        final int radioUnchecked;
        final int errorText;
        final int errorBg;
        final int errorBorder;
        final int successBg;
        final int neutralBg;
        final int ripple;

        DialogPalette(boolean dark) {
            this.dark = dark;
            if (dark) {
                bg = DIALOG_DARK_BG;
                border = 0x26E5DFD4;
                rowBg = 0xFF24201D;
                rowSelectedBg = 0x247CA3B8;
                rowSelectedBorder = 0x667CA3B8;
                inputBg = 0xFF26221F;
                inputBorder = 0x2EE5DFD4;
                accent = DIALOG_DARK_ACCENT;
                onAccent = 0xFF14181B;
                pillBg = 0x247CA3B8;
                pillBorder = 0x4D7CA3B8;
                textPrimary = 0xFFEFECE6;
                textSecondary = 0xFFA39B90;
                radioUnchecked = 0xFF8C847A;
                errorText = 0xFFE59A9A;
                errorBg = 0x22E59A9A;
                errorBorder = 0x40E59A9A;
                successBg = 0x1E7CA3B8;
                neutralBg = 0x14FFFFFF;
                ripple = 0x337CA3B8;
            } else {
                bg = DIALOG_LIGHT_BG;
                border = 0x1F3B3D3F;
                rowBg = 0xFFF1EBE0;
                rowSelectedBg = 0x1A4B6B7C;
                rowSelectedBorder = 0x554B6B7C;
                inputBg = 0xFFFFFDF9;
                inputBorder = 0x263B3D3F;
                accent = DIALOG_LIGHT_ACCENT;
                onAccent = 0xFFFFFFFF;
                pillBg = 0x184B6B7C;
                pillBorder = 0x3D4B6B7C;
                textPrimary = 0xFF2E2A26;
                textSecondary = 0xFF787066;
                radioUnchecked = 0xFF8A7F70;
                errorText = 0xFFB4462F;
                errorBg = 0x16B4462F;
                errorBorder = 0x33B4462F;
                successBg = 0x164B6B7C;
                neutralBg = 0x0F000000;
                ripple = 0x244B6B7C;
            }
        }
    }

    /**
     * 停在别人的页面上时给用户三个出口：改接入方式 / 退出 / 取消。
     *
     * 这种页面（隧道断在半路返回的纯文本、运营商插页之类）里没有侧边栏，也没有我们的
     * 任何入口；直接退出就再也改不了地址，直接替换页面又剥夺了用户「先看一眼」的选择。
     * 所以只弹对话框：不换页、不退出，点外面或按返回都等于取消。
     */
    private void promptForForeignPage() {
        if (isFinishing() || isDestroyed()) return;
        if (foreignPageDialog != null && foreignPageDialog.isShowing()) return;   // 不叠第二层
        final boolean dark = isDarkTheme();
        AlertDialog dialog = new AlertDialog.Builder(this, dialogThemeRes(dark))
                .setTitle("这个页面不是 Hana 的页面")
                .setMessage("可能是网络被插了东西，或者隧道断在半路。可以换一种接入方式再连，也可以直接退出。")
                .setCancelable(true)
                .setPositiveButton("改接入方式", (d, which) -> promptForStartUrl(null, null))
                .setNeutralButton("退出", (d, which) -> finish())
                .setNegativeButton("取消", null)
                .create();
        applyDialogWindowSurface(dialog, new DialogPalette(dark));
        dialog.setOnShowListener((d) -> styleSimpleAlertDialog(dialog, dark));
        dialog.setOnDismissListener((d) -> {
            if (foreignPageDialog == dialog) foreignPageDialog = null;
        });
        foreignPageDialog = dialog;
        dialog.show();
    }

    private void renderSetupPage(String heading, String detail) {
        if (web == null) return;
        errorPageShown = true;
        boolean dark = isDarkTheme();
        web.setBackgroundColor(dark ? THEME_DARK_BG : THEME_LIGHT_BG);
        String pageBg = dark ? "#171310" : "#F8F4ED";
        String textColor = dark ? "#E5DFD4" : "#2F2A24";
        String mutedColor = dark ? "#9C9387" : "#787066";
        String btnBg = dark ? "#7CA3B8" : "#4B6B7C";
        String btnFg = dark ? "#14181B" : "#FFFFFF";
        String html = "<!DOCTYPE html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">"
                + "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">"
                + "<style>"
                + "html,body{margin:0;height:100%;background:" + pageBg + ";color:" + textColor + ";"
                + "font-family:-apple-system,'PingFang SC','Microsoft YaHei',system-ui,sans-serif}"
                + "body{padding:calc(env(safe-area-inset-top) + 88px) 24px 24px;box-sizing:border-box}"
                + "h1{font-size:22px;margin:0 0 10px}"
                + ".url{margin:0 0 26px;color:" + mutedColor + ";font-size:13px;line-height:1.7;word-break:break-all}"
                + ".btn{display:block;padding:15px;border-radius:14px;background:" + btnBg + ";color:" + btnFg + ";"
                + "font-size:16px;font-weight:600;text-align:center;text-decoration:none}"
                + ".hint{margin-top:26px;color:" + mutedColor + ";font-size:12.5px;line-height:1.85}"
                + "</style></head><body>"
                + "<h1>" + escapeHtml(heading) + "</h1>"
                + "<p class=\"url\">" + escapeHtml(detail) + "</p>"
                + "<a class=\"btn\" href=\"" + SCHEME_SETUP + "://edit-url\">接入方式</a>"
                + "<p class=\"hint\">网关要跑在那台电脑上。USB 连着电脑用「本机 / USB」，"
                + "不在同一网络用 Tailscale 的 100.x 地址，出差在外用公网隧道。</p>"
                + "</body></html>";
        web.loadDataWithBaseURL(null, html, "text/html", "UTF-8", null);
    }

    /**
     * 原生「接入方式」对话框：整个 App 里唯一能改开始地址的地方。
     *
     * 四种方式（本机 / USB、Tailscale、公网隧道、自定义）各记一个地址，切回某种方式时
     * 显示它上次的地址；每行右侧的「测试」只对 /api/mobile/bootstrap 发一次裸 GET，
     * 把「通不通、多少毫秒」告诉用户。样式随深浅色主题切换（warm-paper #F8F4ED / dark #1C1917）。
     *
     * @param reason    为什么弹（连不上某地址时带上），可为 null
     * @param attempted 上次失败 / 输入的内容，再打开时留在输入框里，可为 null
     */
    private void promptForStartUrl(String reason, String attempted) {
        if (web == null) return;
        if (urlDialog != null && urlDialog.isShowing()) return;   // 不叠第二层

        final boolean dark = isDarkTheme();
        final DialogPalette palette = new DialogPalette(dark);
        final float density = getResources().getDisplayMetrics().density;
        final int padH = Math.round(density * 20);
        final int stroke = Math.max(1, Math.round(density));

        final StartUrlDialog state = new StartUrlDialog(palette);
        final LinearLayout content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        content.setPadding(padH, Math.round(density * 8), padH, Math.round(density * 6));

        if (reason != null && !reason.isEmpty()) {
            TextView reasonView = new TextView(this);
            reasonView.setText(reason);
            reasonView.setTextSize(13f);
            reasonView.setTextColor(palette.errorText);
            reasonView.setLineSpacing(0f, 1.25f);
            reasonView.setPadding(Math.round(density * 12), Math.round(density * 9),
                    Math.round(density * 12), Math.round(density * 9));
            reasonView.setBackground(roundedRectDrawable(
                    palette.errorBg, palette.errorBorder, stroke, 12f * density));
            LinearLayout.LayoutParams reasonParams = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
            reasonParams.bottomMargin = Math.round(density * 10);
            content.addView(reasonView, reasonParams);
        }

        ColorStateList radioTint = new ColorStateList(
                new int[][]{{android.R.attr.state_checked}, {}},
                new int[]{palette.accent, palette.radioUnchecked});

        for (int i = 0; i < MODES.length; i += 1) {
            final int index = i;

            final RadioButton radio = new RadioButton(this);
            radio.setText(MODE_LABELS[i]);
            radio.setSingleLine(true);
            radio.setTextSize(14.5f);
            radio.setTextColor(palette.textPrimary);
            radio.setButtonTintList(radioTint);
            radio.setBackground(null);
            radio.setPadding(Math.round(density * 6), 0, 0, 0);
            state.radios[i] = radio;

            final Button test = new Button(this);
            test.setText("测试");
            test.setAllCaps(false);
            test.setTextSize(12.5f);
            test.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
            test.setTextColor(palette.accent);
            test.setMinimumWidth(0);
            test.setMinWidth(0);
            test.setMinimumHeight(0);
            test.setMinHeight(0);
            test.setStateListAnimator(null);
            test.setElevation(0f);
            test.setPadding(Math.round(density * 13), Math.round(density * 6),
                    Math.round(density * 13), Math.round(density * 6));
            test.setBackground(pillRippleDrawable(
                    palette.pillBg, palette.pillBorder, stroke, 999f * density, palette.ripple));

            LinearLayout row = new LinearLayout(this);
            row.setOrientation(LinearLayout.HORIZONTAL);
            row.setGravity(Gravity.CENTER_VERTICAL);
            row.setPadding(Math.round(density * 10), Math.round(density * 6),
                    Math.round(density * 10), Math.round(density * 6));
            state.rows[i] = row;
            row.addView(radio, new LinearLayout.LayoutParams(
                    0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
            row.addView(test, new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT));
            LinearLayout.LayoutParams rowParams = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
            rowParams.bottomMargin = Math.round(density * 6);
            content.addView(row, rowParams);

            row.setOnClickListener(v -> state.select(MODES[index]));
            radio.setOnClickListener(v -> state.select(MODES[index]));
            test.setOnClickListener(v -> state.probe(index));
        }

        LinearLayout.LayoutParams inputParams = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        inputParams.topMargin = Math.round(density * 6);
        content.addView(state.input, inputParams);

        LinearLayout.LayoutParams hintParams = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        hintParams.topMargin = Math.round(density * 6);
        content.addView(state.hint, hintParams);

        LinearLayout.LayoutParams statusParams = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        statusParams.topMargin = Math.round(density * 10);
        content.addView(state.status, statusParams);

        ScrollView scroll = new ScrollView(this);
        scroll.setOverScrollMode(View.OVER_SCROLL_IF_CONTENT_SCROLLS);
        scroll.addView(content);

        AlertDialog.Builder builder = new AlertDialog.Builder(this, dialogThemeRes(dark))
                .setCustomTitle(buildDialogTitleView("接入方式", palette))
                .setView(scroll)
                .setCancelable(true)                     // 返回键 / 点外面也能取消
                .setPositiveButton("连接", null)          // 真正的点击在 setOnShowListener 里接管
                .setNegativeButton("取消", null);

        final AlertDialog dialog = builder.create();
        applyDialogWindowSurface(dialog, palette);
        state.dialog = dialog;
        state.prepare(attempted);
        dialog.setOnShowListener((d) -> {
            applyDialogWindowSurface(dialog, palette);
            styleDialogActionButtons(dialog, palette, true);
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener((v) -> {
                String mode = state.selected[0];
                String typed = state.input.getText().toString();
                String normalized = normalizeStartUrl(typed, mode);
                if (normalized == null) {
                    Toast.makeText(this, "地址要写成 主机:端口 或 http://主机:端口/", Toast.LENGTH_LONG).show();
                    return;                              // 不关对话框，接着改就是了
                }
                notePortCorrection(typed, normalized);
                connectAfterConfirm(mode, normalized);
            });
        });
        dialog.setOnDismissListener((d) -> {
            probeSeq += 1;                           // 关掉之后才到的探测结果一律作废
            if (urlDialog == dialog) urlDialog = null;
        });
        urlDialog = dialog;
        dialog.show();
    }

    /**
     * 「接入方式」对话框的视图与状态。
     *
     * 单独拎成一个内部类，是因为它同时要管四个单选、四份草稿和一个异步探测结果；
     * 全塞进 promptForStartUrl 的话，lambda 之间得穿一堆平行数组。
     */
    private final class StartUrlDialog {
        final DialogPalette palette;
        final EditText input = new EditText(MainActivity.this);
        final TextView hint = new TextView(MainActivity.this);
        final TextView status = new TextView(MainActivity.this);
        final RadioButton[] radios = new RadioButton[MODES.length];
        final LinearLayout[] rows = new LinearLayout[MODES.length];
        /** 每种方式在本次对话框里的草稿，初值是该方式上次记住的地址。 */
        final String[] draft = new String[MODES.length];
        final String[] selected = {currentMode};
        AlertDialog dialog;

        StartUrlDialog(DialogPalette palette) {
            this.palette = palette;
            float density = getResources().getDisplayMetrics().density;

            input.setSingleLine(true);
            input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
            input.setTextSize(14.5f);
            input.setTextColor(palette.textPrimary);
            input.setHintTextColor(palette.textSecondary);
            input.setHighlightColor(palette.ripple);
            input.setBackground(inputFieldBackground(palette, density));
            input.setPadding(Math.round(density * 12), Math.round(density * 10),
                    Math.round(density * 12), Math.round(density * 10));

            hint.setTextSize(12.5f);
            hint.setTextColor(palette.textSecondary);
            hint.setLineSpacing(0f, 1.25f);
            hint.setPadding(Math.round(density * 2), 0, Math.round(density * 2), 0);

            status.setTextSize(13f);
            status.setTextColor(palette.textSecondary);
            status.setLineSpacing(0f, 1.25f);
            status.setPadding(Math.round(density * 12), Math.round(density * 8),
                    Math.round(density * 12), Math.round(density * 8));
            status.setVisibility(View.GONE);

            for (int i = 0; i < MODES.length; i += 1) {
                draft[i] = rememberedUrlFor(MODES[i]);
            }
        }

        /** 首次铺屏：把上次失败的地址放回当前方式，再按当前方式刷新一遍。 */
        void prepare(String attempted) {
            if (attempted != null && !attempted.isEmpty()) {
                draft[modeIndex(selected[0])] = attempted;
            }
            render();
        }

        /** 点中某一行：先把当前输入存进旧方式的草稿，再显示新方式上次的地址。 */
        void select(String mode) {
            if (mode.equals(selected[0])) {
                radios[modeIndex(mode)].setChecked(true);
                return;
            }
            draft[modeIndex(selected[0])] = input.getText().toString();
            selected[0] = mode;
            render();
        }

        /** 按当前选中的方式铺一遍输入框、提示与状态行；没有 RadioGroup，手动保证只选一个。 */
        private void render() {
            float density = getResources().getDisplayMetrics().density;
            int stroke = Math.max(1, Math.round(density));
            float rowRadius = 12f * density;
            int index = modeIndex(selected[0]);
            for (int i = 0; i < MODES.length; i += 1) {
                boolean checked = i == index;
                radios[i].setChecked(checked);
                radios[i].setTypeface(Typeface.create(
                        checked ? "sans-serif-medium" : "sans-serif", Typeface.NORMAL));
                if (rows[i] != null) {
                    rows[i].setBackground(checked
                            ? roundedRectDrawable(palette.rowSelectedBg, palette.rowSelectedBorder, stroke, rowRadius)
                            : roundedRectDrawable(palette.rowBg, 0, 0, rowRadius));
                }
            }
            input.setText(draft[index]);
            input.setSelection(input.getText().length());
            input.setHint(MODE_PLACEHOLDERS[index]);
            hint.setText(MODE_HINTS[index]);
            hint.setVisibility(MODE_HINTS[index].isEmpty() ? View.GONE : View.VISIBLE);
            status.setVisibility(View.GONE);
        }

        /** 某一行右侧的「测试」：选中的那行测输入框里的内容，其他行测它记着的地址。 */
        void probe(int index) {
            // 先按这一行的接入方式收一遍：本机 / USB 的端口会被纠到网关端口，
            // 否则「测试」打到 23917 报连不上、「连接」却打到 24000 通了，两处说法对不上。
            String address = normalizeStartUrl(
                    index == modeIndex(selected[0]) ? input.getText().toString() : draft[index], MODES[index]);
            final int seq = ++probeSeq;
            final String label = MODE_LABELS[index];
            float density = getResources().getDisplayMetrics().density;
            float statusRadius = 10f * density;
            status.setVisibility(View.VISIBLE);
            status.setBackground(roundedRectDrawable(palette.neutralBg, 0, 0, statusRadius));
            status.setTextColor(palette.textSecondary);
            status.setText(label + "：正在测试…");
            probeBootstrap(address, (reachable, detail) -> {
                if (seq != probeSeq) return;               // 只有最后一次探测算数
                if (dialog == null || !dialog.isShowing()) return;
                status.setVisibility(View.VISIBLE);
                status.setBackground(roundedRectDrawable(
                        reachable ? palette.successBg : palette.errorBg, 0, 0, statusRadius));
                status.setTextColor(reachable ? palette.accent : palette.errorText);
                status.setText(label + "：" + detail);
            });
        }
    }

    /** 探测结果回调；只在主线程调用。 */
    private interface ProbeCallback {
        void onProbe(boolean reachable, String detail);
    }

    /**
     * 对 <base>/api/mobile/bootstrap 发一次裸 GET，回答「这张地址通不通」。
     *
     * 不发 Cookie、不发 Authorization、不跟随重定向，连接与读取各 4 秒（所以超时可能超过 4 秒）；
     * 日志里只有 origin 与固定的探测路径，不出现查询串、响应或凭据。
     */
    private void probeBootstrap(String address, ProbeCallback callback) {
        final String probeUrl = bootstrapProbeUrl(normalizeStartUrl(address));
        if (probeUrl == null) {
            callback.onProbe(false, "先填一个 http:// 或 https:// 地址");
            return;
        }
        Log.i(TAG, "probe " + probeUrl);
        Thread worker = new Thread(() -> {
            boolean reachable;
            String detail;
            long startedAt = SystemClock.elapsedRealtime();
            HttpURLConnection connection = null;
            try {
                connection = (HttpURLConnection) URI.create(probeUrl).toURL().openConnection();
                connection.setRequestMethod("GET");
                connection.setInstanceFollowRedirects(false);
                connection.setConnectTimeout(PROBE_TIMEOUT_MS);
                connection.setReadTimeout(PROBE_TIMEOUT_MS);
                connection.setUseCaches(false);
                connection.setRequestProperty("Accept", "application/json");
                int code = connection.getResponseCode();
                long cost = SystemClock.elapsedRealtime() - startedAt;
                if (code >= 200 && code <= 299) {
                    reachable = true;
                    detail = "可达 " + cost + " ms";
                } else if (code == 401 || code == 403) {
                    // 401/403 也可能来自 WAF、反代、错误的路由，不能一口咬定「需要登录」
                    reachable = true;
                    detail = "服务端返回 HTTP " + code + "（未带登录）";
                } else if (code >= 300 && code <= 399) {
                    reachable = false;
                    detail = "被重定向（HTTP " + code + "）";
                } else {
                    reachable = false;
                    detail = "HTTP " + code;
                }
            } catch (SocketTimeoutException e) {
                reachable = false;
                // 连接与读取各 4 秒，所以「超时」不等于 4 秒整：文案不能写死成 4 秒
                detail = "超时（连接或读取超过 4 秒）";
            } catch (ConnectException e) {
                reachable = false;
                detail = "连接被拒";
            } catch (UnknownHostException e) {
                reachable = false;
                detail = "解析不到域名";
            } catch (SSLException e) {
                reachable = false;
                detail = "证书或 TLS 失败";
            } catch (Exception e) {
                reachable = false;
                detail = "连不上";
            } finally {
                if (connection != null) connection.disconnect();
            }
            final boolean ok = reachable;
            final String text = detail;
            runOnUiThread(() -> {
                if (isFinishing() || isDestroyed()) return;
                callback.onProbe(ok, text);
            });
        }, "hana-probe");
        worker.setDaemon(true);
        worker.start();
    }

    /**
     * 把用户填的地址收成 origin + /api/mobile/bootstrap；地址不合法返回 null。
     *
     * 只取 scheme 与 authority：用户可能填了带路径或查询串的地址（比如 https://host/app/），
     * 探测仍该打到网关根上的那个接口。
     */
    static String bootstrapProbeUrl(String normalizedBase) {
        if (normalizedBase == null) return null;
        try {
            URI uri = new URI(normalizedBase);
            String scheme = uri.getScheme();
            String authority = uri.getRawAuthority();
            if (scheme == null || authority == null || authority.isEmpty()) return null;
            if (uri.getRawUserInfo() != null) return null;
            scheme = scheme.toLowerCase(Locale.ROOT);
            if (!"http".equals(scheme) && !"https".equals(scheme)) return null;
            return scheme + "://" + authority + PROBE_PATH;
        } catch (Exception e) {
            return null;
        }
    }

    /** 记住这次选的接入方式和地址，下次启动用它。 */
    private void rememberMode(String mode, String normalized) {
        currentMode = mode;
        SharedPreferences.Editor editor = getSharedPreferences(PREFS, MODE_PRIVATE).edit();
        editor.putString(keyForMode(mode), normalized);
        editor.putString(KEY_LAST_MODE, mode);
        editor.apply();
    }

    /**
     * 旧版本只有一个全局地址；搬进「自定义」并记住模式，搬完就把旧键删掉。
     *
     * 只在旧键还在时跑一次；没这个键的用户（含全新安装）不走这里，按 normalizeMode 的规则取默认值。
     */
    private void migrateLegacyStartUrl(SharedPreferences prefs) {
        if (!prefs.contains(KEY_URL_LEGACY)) return;
        String legacy = normalizeStartUrl(prefs.getString(KEY_URL_LEGACY, null));
        SharedPreferences.Editor editor = prefs.edit();
        if (legacy != null && !prefs.contains(keyForMode(MODE_CUSTOM))) {
            editor.putString(keyForMode(MODE_CUSTOM), legacy);
        }
        if (!prefs.contains(KEY_LAST_MODE)) {
            editor.putString(KEY_LAST_MODE, MODE_CUSTOM);
        }
        editor.remove(KEY_URL_LEGACY);
        editor.apply();
    }

    /** 该方式记住的地址；没存过或存坏了就回退到它的默认值。 */
    private String rememberedUrlFor(String mode) {
        String stored = prefs == null ? null : prefs.getString(keyForMode(mode), null);
        String normalized = normalizeStartUrl(stored, mode);
        if (normalized != null && stored != null && MODE_LOCAL.equals(mode) && !normalized.equals(stored)) {
            // 本机 / USB 存着别的端口（旧版本留下的、或手填了上游端口）：就地把配置改对，
            // 免得每次启动都纠一遍，而输入框里还摆着那个连不上的地址。只动本机 / USB 这一格。
            Log.i(TAG, "usb mode: stored url corrected " + redactUrlForLog(stored)
                    + " -> " + redactUrlForLog(normalized) + " (gateway port " + GATEWAY_PORT + ")");
            prefs.edit().putString(keyForMode(mode), normalized).apply();
        }
        return normalized != null ? normalized : defaultUrlFor(mode);
    }

    /**
     * 本机 / USB 把用户填的端口纠到网关端口时，日志和提示各说一遍。
     *
     * 不纠正就静默接受的话，用户拿到的是一个永远连不上的地址，界面上还看不出哪错了；
     * 但纠正本身也是一次「替用户改输入」，不说一声同样是坑，所以提示里直接讲清改了什么。
     */
    private void notePortCorrection(String typed, String normalized) {
        String plain = normalizeStartUrl(typed);
        if (plain == null || plain.equals(normalized)) return;   // 没改端口（只是补了 scheme / 斜杠之类）
        Log.i(TAG, "usb mode: port corrected to gateway " + GATEWAY_PORT
                + " " + redactUrlForLog(plain) + " -> " + redactUrlForLog(normalized));
        Toast.makeText(this, "本机 / USB 只连网关端口 " + GATEWAY_PORT + "，端口已改成 " + GATEWAY_PORT,
                Toast.LENGTH_LONG).show();
    }

    /** 每种方式的默认值；空串表示「等用户自己填」。 */
    private static String defaultUrlFor(String mode) {
        if (MODE_LOCAL.equals(mode)) return LOCAL_URL;
        if (MODE_CUSTOM.equals(mode)) return DEFAULT_URL;
        return "";
    }

    private static String keyForMode(String mode) {
        if (MODE_LOCAL.equals(mode)) return KEY_URL_LOCAL;
        if (MODE_TAILSCALE.equals(mode)) return KEY_URL_TAILSCALE;
        if (MODE_TUNNEL.equals(mode)) return KEY_URL_TUNNEL;
        return KEY_URL_CUSTOM;
    }

    /** 存坏 / 旧值不认识时按「本机 / USB」处理：它是唯一不用提前配网络的方式。 */
    private static String normalizeMode(String raw) {
        for (String mode : MODES) {
            if (mode.equals(raw)) return mode;
        }
        // 全新安装（或存坏了）先试「本机 / USB」：它是唯一不需要提前配网络的方式，
        // 连不上时错误页的「接入方式」会把三条预设都摆出来。
        return MODE_LOCAL;
    }

    private static int modeIndex(String mode) {
        for (int i = 0; i < MODES.length; i += 1) {
            if (MODES[i].equals(mode)) return i;
        }
        return MODES.length - 1;
    }

    /**
     * 「连接」按下后的最后一步：地址都校验过了，远程明文 HTTP 先问一句，其余直接连。
     *
     * 只会在这里问：启动、重载、恢复上次地址都走 startWithUrl，不经过这条路，
     * 所以不会每次开 App 都弹。取消就什么都不做，设置对话框还开着，用户接着改。
     */
    private void connectAfterConfirm(String mode, String normalized) {
        if (!isRemoteCleartext(normalized)) {
            commitStartUrl(mode, normalized);
            return;
        }
        final boolean dark = isDarkTheme();
        AlertDialog dialog = new AlertDialog.Builder(this, dialogThemeRes(dark))
                .setTitle("这条连接是明文 HTTP")
                .setMessage("链路上的中间人能读到并改动传输的内容。如果不是你自己的局域网，换 HTTPS 更稳当。")
                .setCancelable(true)                        // 返回键 / 点外面也等于取消
                .setPositiveButton("仍然连接", (d, which) -> commitStartUrl(mode, normalized))
                .setNegativeButton("取消", null)
                .create();
        applyDialogWindowSurface(dialog, new DialogPalette(dark));
        dialog.setOnShowListener((d) -> styleSimpleAlertDialog(dialog, dark));
        dialog.show();
    }

    /** 确认（或无需确认）之后：关掉设置对话框、记住这次的地址与方式、加载。 */
    private void commitStartUrl(String mode, String normalized) {
        if (urlDialog != null) urlDialog.dismiss();
        rememberMode(mode, normalized);
        startWithUrl(normalized);
    }

    /** 加载刚确认的地址。 */
    private void startWithUrl(String normalized) {
        // 换地址就是换站点：上一站的回合轮询必须先停。否则它的下一拍会带着旧站 arm 时
        // 抓下的登录 cookie，去问刚刚填进来的新站（地址取实时 startUrl，凭据却是快照）。
        disarmTurnWatch("start url changed");
        startUrl = normalized;
        errorPageShown = false;
        Log.i(TAG, "start url -> " + redactUrlForLog(normalized));
        if (web != null) web.loadUrl(normalized);
    }

    /**
     * 把用户输入规整成能加载的 http(s) URL；不合格返回 null。
     *
     * 刻意只用 JDK 类型（java.net.URI），不碰 android.*：这样这段校验能被
     * tests/url_guard.test.mjs 原文抽出来在裸 JVM 上编译执行——测的就是真正进包的那段代码。
     * 方法体里也别写带大括号的字符串字面量：测试靠大括号配对来切方法。
     */
    static String normalizeStartUrl(String raw) {
        if (raw == null) return null;
        String s = raw.trim();
        if (s.isEmpty() || s.length() > MAX_URL_LENGTH) return null;
        for (int i = 0; i < s.length(); i += 1) {
            char c = s.charAt(i);
            if (c <= ' ' || c == 0x7f) return null;          // 空白与控制字符一律不收
        }

        boolean hasScheme = s.matches("[A-Za-z][A-Za-z0-9+.\\-]*://.*");
        boolean bareHostPort = s.matches("[A-Za-z][A-Za-z0-9+.\\-]*:[0-9]+(/.*)?");
        if (hasScheme) {
            String declared = s.substring(0, s.indexOf("://")).toLowerCase(Locale.ROOT);
            if (!"http".equals(declared) && !"https".equals(declared)) return null;
            s = declared + s.substring(s.indexOf("://"));     // 协议名统一小写
        } else if (bareHostPort) {
            s = "http://" + s;                               // localhost:24000
        } else if (s.matches("[A-Za-z][A-Za-z0-9+.\\-]*:.*")) {
            return null;                                     // javascript: / file: / intent: / data:
        } else {
            s = "http://" + s;                               // 192.168.x.x:24000、example.com
        }

        URI uri;
        try {
            uri = new URI(s);
        } catch (Exception e) {
            return null;
        }
        String scheme = uri.getScheme();
        String host = uri.getHost();
        if (scheme == null || host == null || host.isEmpty()) return null;
        scheme = scheme.toLowerCase(Locale.ROOT);
        if (!"http".equals(scheme) && !"https".equals(scheme)) return null;
        if (uri.getUserInfo() != null) return null;          // http://user:pw@host 这种写法不收
        // :0 不是「默认端口」。只拒绝 > 65535 会让 http://host:0/ 存进配置，而 isSafeHttpUrl
        // 又拒绝它，于是同源判断、文件选择、下载校验全判无效。归一化阶段就拦住。
        int port = uri.getPort();
        if (port != -1 && (port < 1 || port > 65535)) return null;
        String authority = uri.getRawAuthority();
        if (authority == null || authority.isEmpty()) return null;

        StringBuilder out = new StringBuilder(s.length() + 1);
        out.append(scheme).append("://").append(authority);
        String path = uri.getRawPath();
        if (path == null || path.isEmpty()) {
            out.append('/');                                 // 只有主机时补根路径
        } else {
            out.append(path);
        }
        if (uri.getRawQuery() != null) out.append('?').append(uri.getRawQuery());
        if (uri.getRawFragment() != null) out.append('#').append(uri.getRawFragment());
        return out.toString();
    }

    /**
     * 按接入方式收地址：本机 / USB 必须落在网关端口上，其余方式原样返回。
     *
     * normalizeStartUrl 只管「端口合不合法」，而 23917 这种上游端口完全合法——
     * 但 USB 模式的语义是 adb reverse 到网关，端口不对就永远连不上，界面上还看不出错。
     * 这里选「纠正」而不是「拒绝」：地址多半是从别处抄来或旧版本留下的，用户并没有「换端口」的意图，
     * 拒绝只会让他在对话框里反复试；纠正后能连上，调用方再弹提示、记日志说清改了什么。
     *
     * 纯 Java（不碰 android.*），可被 tests/url_guard.test.mjs 原文抽出来在裸 JVM 上跑。
     */
    static String normalizeStartUrl(String raw, String mode) {
        String normalized = normalizeStartUrl(raw);
        if (normalized == null) return null;
        if (!MODE_LOCAL.equals(mode)) return normalized;   // 自定义 / 局域网 / 隧道：端口是用户自己的事
        return withPort(normalized, GATEWAY_PORT);
    }

    /**
     * 换掉一个已归一化地址的端口，返回值同样是归一化形状；换不了返回 null。
     *
     * 不靠 replace(":" + 旧端口, …)：那样会误伤路径与查询串里的数字，旧端口写隐形（默认端口）时也换不动。
     * 这里用 URI 拆出 scheme、host，再拼一个校验过的 int 端口——
     * 拼进去的一定是 1..65535 的整数，host:0、host: 这类半截写法漏不回来。
     */
    static String withPort(String normalized, int port) {
        if (normalized == null || port < 1 || port > 65535) return null;
        URI uri;
        try {
            uri = new URI(normalized);
        } catch (Exception e) {
            return null;
        }
        String scheme = uri.getScheme();
        String host = uri.getHost();
        if (scheme == null || host == null || host.isEmpty()) return null;
        scheme = scheme.toLowerCase(Locale.ROOT);
        if (!"http".equals(scheme) && !"https".equals(scheme)) return null;
        if (uri.getRawUserInfo() != null) return null;
        // IPv6 字面量：getHost() 有的版本带方括号（[::1]），有的不带；没带就补上，带了不再包一层
        String hostPart = host.startsWith("[") || host.indexOf(':') < 0 ? host : "[" + host + "]";

        StringBuilder out = new StringBuilder(hostPart.length() + 16);
        out.append(scheme).append("://").append(hostPart).append(':').append(port);
        String path = uri.getRawPath();
        if (path == null || path.isEmpty()) {
            out.append('/');                                 // 只有主机时补根路径
        } else {
            out.append(path);
        }
        if (uri.getRawQuery() != null) out.append('?').append(uri.getRawQuery());
        if (uri.getRawFragment() != null) out.append('#').append(uri.getRawFragment());
        return out.toString();
    }

    /**
     * 日志用的地址：只留 scheme://host[:port] 和一个路径标志。
     *
     * 完整地址会进 logcat，而用户完全可能把 token 放在 query 或 fragment 里
     * （例如 https://host:24000/#token=xxx）。所以路径内容、查询串、fragment 都不出现，
     * 只保留「是不是根路径」这一个信息量，方便对着日志判断地址填歪了没有。
     */
    static String redactUrlForLog(String raw) {
        if (raw == null || raw.trim().isEmpty()) return "(unset)";
        try {
            URI uri = new URI(raw);
            String scheme = uri.getScheme();
            String host = uri.getHost();
            if (scheme == null || host == null || host.isEmpty()) return "(unparsable)";
            // URI.getHost() 对 IPv6 字面量已经带方括号（[::1]），不能再包一层
            String authority = host.startsWith("[") || host.indexOf(':') < 0 ? host : "[" + host + "]";
            int port = uri.getPort();
            if (port != -1) authority = authority + ":" + port;
            String path = uri.getRawPath();
            boolean root = path == null || path.isEmpty() || "/".equals(path);
            return scheme.toLowerCase(Locale.ROOT) + "://" + authority
                    + " path=" + (root ? "/" : "set");
        } catch (Exception e) {
            return "(unparsable)";
        }
    }

    /**
     * 这条地址是不是「远程明文 HTTP」：http 且主机不在本机 / 内网 / 隧道网段里。
     *
     * 只用来决定「连接前要不要多问一句」，不是拦截：解析不出 host 就返回 false，
     * 宁可少弹一次，也不因为一个怪地址把人挡在门外。域名看不出是谁的机器，按远程处理——
     * 多问一句可以，静默放过不行。IPv4 只认字面量、不做解析；IPv6 剥掉方括号后按前缀比较，
     * 全程不碰 InetAddress（那会触发 DNS）。
     *
     * 纯 Java（不碰 android.*），可被 tests/url_guard.test.mjs 原文抽出来在裸 JVM 上跑；
     * 方法体里别写带大括号的字符串字面量（测试靠大括号配对切方法）。
     */
    static boolean isRemoteCleartext(String url) {
        if (url == null) return false;
        String s = url.trim();
        if (s.isEmpty()) return false;
        URI uri;
        try {
            uri = new URI(s);
        } catch (Exception e) {
            return false;
        }
        String scheme = uri.getScheme();
        String host = uri.getHost();
        if (scheme == null || host == null || host.isEmpty()) return false;
        if (!"http".equalsIgnoreCase(scheme)) return false;   // https 与其它协议不在这里问

        String h = host.toLowerCase(Locale.ROOT);
        if (h.endsWith(".")) h = h.substring(0, h.length() - 1);   // localhost. 这种根域写法

        // IPv6 字面量（getHost() 带方括号）：这个 App 的四种接入方式都不碰 IPv6
        // （USB 是 127.0.0.1、Tailscale 是 100.64/10、隧道是域名），所以不细分网段：
        // 只认环回 ::1，其余按远程处理。多弹一次确认是无害的，漏报才有害。
        if (h.startsWith("[")) {
            int close = h.indexOf(']');
            String v6 = close > 0 ? h.substring(1, close) : h.substring(1);
            return !("::1".equals(v6) || "0:0:0:0:0:0:0:1".equals(v6));
        }

        if ("localhost".equals(h)) return false;

        // IPv4 只按字面量判：不是四段十进制就当域名（域名的机器在哪，字面上看不出来）
        String[] parts = h.split("\\.", -1);
        if (parts.length != 4) return true;
        int[] octet = new int[4];
        for (int i = 0; i < 4; i += 1) {
            if (parts[i].isEmpty() || parts[i].length() > 3) return true;
            for (int j = 0; j < parts[i].length(); j += 1) {
                char c = parts[i].charAt(j);
                if (c < '0' || c > '9') return true;     // 出现字母就是域名
            }
            octet[i] = Integer.parseInt(parts[i]);
            if (octet[i] > 255) return true;             // 不是合法地址，按远程
        }
        if (octet[0] == 127) return false;                            // 127.0.0.0/8 环回
        if (octet[0] == 10) return false;                             // 10.0.0.0/8
        if (octet[0] == 192 && octet[1] == 168) return false;         // 192.168.0.0/16
        if (octet[0] == 172 && octet[1] >= 16 && octet[1] <= 31) return false;    // 172.16.0.0/12
        if (octet[0] == 169 && octet[1] == 254) return false;         // 169.254.0.0/16 链路本地
        if (octet[0] == 100 && octet[1] >= 64 && octet[1] <= 127) return false;   // 100.64.0.0/10，Tailscale 在内
        return true;
    }

    /** 仅接受结构有效、无 userinfo 的 HTTP(S) URL。 */
    static boolean isSafeHttpUrl(String raw) {
        if (raw == null || raw.isEmpty()) return false;
        try {
            URI uri = new URI(raw);
            String scheme = uri.getScheme();
            String host = uri.getHost();
            if (scheme == null || host == null || host.isEmpty() || uri.getRawAuthority() == null) return false;
            scheme = scheme.toLowerCase(Locale.ROOT);
            if (!"http".equals(scheme) && !"https".equals(scheme)) return false;
            if (uri.getRawUserInfo() != null) return false;
            int port = uri.getPort();
            return port == -1 || (port >= 1 && port <= 65535);
        } catch (Exception e) {
            return false;
        }
    }

    /** 严格比较 HTTP(S) scheme、host 与 effective port。 */
    static boolean sameOrigin(String candidate, String configuredUrl) {
        if (!isSafeHttpUrl(candidate) || !isSafeHttpUrl(configuredUrl)) return false;
        try {
            URI target = new URI(candidate);
            URI configured = new URI(configuredUrl);
            String targetScheme = target.getScheme().toLowerCase(Locale.ROOT);
            String configuredScheme = configured.getScheme().toLowerCase(Locale.ROOT);
            if (!targetScheme.equals(configuredScheme)
                    || !target.getHost().equalsIgnoreCase(configured.getHost())) return false;
            int targetPort = target.getPort() == -1
                    ? ("https".equals(targetScheme) ? 443 : 80) : target.getPort();
            int configuredPort = configured.getPort() == -1
                    ? ("https".equals(configuredScheme) ? 443 : 80) : configured.getPort();
            return targetPort == configuredPort;
        } catch (Exception e) {
            return false;
        }
    }

    /** 下载只允许同源、无 fragment、路径完全匹配的 workspace content 接口。 */
    static boolean isWorkspaceContentUrl(String candidate, String configuredUrl) {
        if (!sameOrigin(candidate, configuredUrl)) return false;
        try {
            URI uri = new URI(candidate);
            return uri.getRawUserInfo() == null
                    && uri.getRawFragment() == null
                    && "/api/mobile/workspace/content".equals(uri.getRawPath());
        } catch (Exception e) {
            return false;
        }
    }

    /** 只保留安全 basename；拒绝控制字符、路径片段与超长输入。 */
    static String sanitizeDownloadFileName(String raw) {
        if (raw == null || raw.isEmpty() || raw.length() > 4096) return null;
        String pathless = raw.replace('\\', '/');
        int slash = pathless.lastIndexOf('/');
        String basename = slash >= 0 ? pathless.substring(slash + 1) : pathless;
        StringBuilder filtered = new StringBuilder(basename.length());
        for (int i = 0; i < basename.length(); i += 1) {
            char c = basename.charAt(i);
            if (!Character.isISOControl(c)) filtered.append(c);
        }
        String name = filtered.toString().trim();
        if (name.isEmpty() || ".".equals(name) || "..".equals(name)) return null;

        byte[] bytes = name.getBytes(java.nio.charset.StandardCharsets.UTF_8);
        if (bytes.length > 180) {
            int dot = name.lastIndexOf('.');
            String extension = dot > 0 ? name.substring(dot) : "";
            int extensionBytes = extension.getBytes(java.nio.charset.StandardCharsets.UTF_8).length;
            if (extensionBytes > 48) {
                extension = "";
                extensionBytes = 0;
            }
            int budget = 180 - extensionBytes;
            String stem = dot > 0 ? name.substring(0, dot) : name;
            StringBuilder shortened = new StringBuilder();
            int used = 0;
            for (int i = 0; i < stem.length();) {
                int codePoint = stem.codePointAt(i);
                String part = new String(Character.toChars(codePoint));
                int partBytes = part.getBytes(java.nio.charset.StandardCharsets.UTF_8).length;
                if (used + partBytes > budget) break;
                shortened.append(part);
                used += partBytes;
                i += Character.charCount(codePoint);
            }
            name = shortened.append(extension).toString();
        }
        return name.isEmpty() ? null : name;
    }

    /**
     * 决定落盘文件名：默认用原名，只在下载目录里已存在同名文件时才加序号。
     *
     * 以前一律拼 UUID，结果变成「文献总结_20261101-a1da05c9-….docx」这种没法分享的名字。
     * 现在只看名字被没被占：没占就用原名，被占就 -2、-3 往后排，99 个都占才退回短随机。
     * 已知名称来自 DownloadManager；dir 为空或不可见时仍可避开本应用的下载记录。
     */
    static String uniqueDownloadFileName(String raw, File dir, Set<String> knownNames) {
        String name = sanitizeDownloadFileName(raw);
        if (name == null) return null;
        if (!knownNames.contains(name) && (dir == null || !new File(dir, name).exists())) return name;
        int dot = name.lastIndexOf('.');
        int split = dot > 0 ? dot : name.length();
        String base = name.substring(0, split);
        String ext = name.substring(split);
        for (int i = 2; i <= 99; i++) {
            String candidate = base + "-" + i + ext;
            if (!knownNames.contains(candidate) && (dir == null || !new File(dir, candidate).exists())) return candidate;
        }
        return base + "-" + UUID.randomUUID().toString().substring(0, 8) + ext;
    }

    private Set<String> knownDownloadNames() {
        Set<String> names = new HashSet<>();
        DownloadManager manager = (DownloadManager) getSystemService(DOWNLOAD_SERVICE);
        if (manager == null) return names;
        // 分区存储下 File.exists 可能看不到已下载文件；补查当前应用自己的下载记录。
        DownloadManager.Query query = new DownloadManager.Query().setFilterByStatus(
                DownloadManager.STATUS_PENDING | DownloadManager.STATUS_RUNNING |
                DownloadManager.STATUS_PAUSED | DownloadManager.STATUS_SUCCESSFUL);
        try (Cursor rows = manager.query(query)) {
            if (rows == null) return names;
            int title = rows.getColumnIndex(DownloadManager.COLUMN_TITLE);
            while (title >= 0 && rows.moveToNext()) names.add(rows.getString(title));
        } catch (RuntimeException e) {
            Log.w(TAG, "download list unavailable");
        }
        return names;
    }

    /** MIME 与 accept 精确匹配；支持通配类型，拒绝未知类型。 */
    static boolean matchesAcceptedMimeType(String actualMimeType, String acceptedType) {
        if (actualMimeType == null || acceptedType == null) return false;
        String actual = actualMimeType.trim().toLowerCase(Locale.ROOT);
        String accepted = acceptedType.trim().toLowerCase(Locale.ROOT);
        int parameter = actual.indexOf(';');
        if (parameter >= 0) actual = actual.substring(0, parameter).trim();
        int slash = actual.indexOf('/');
        if (slash <= 0 || slash == actual.length() - 1 || actual.indexOf('/', slash + 1) >= 0
                || actual.indexOf('*') >= 0) return false;
        if ("*/*".equals(accepted)) return true;
        if (accepted.endsWith("/*")) {
            int acceptedSlash = accepted.indexOf('/');
            return acceptedSlash > 0 && acceptedSlash == accepted.length() - 2
                    && actual.substring(0, slash).equals(accepted.substring(0, acceptedSlash));
        }
        return actual.equals(accepted);
    }

    /** 未知 MIME 只在用户明确选择任意类型时放行；MIME 不承担 URI 权限判断。 */
    static boolean acceptsFileMimeType(String actualMimeType, ArrayList<String> acceptedTypes) {
        if (acceptedTypes == null) return false;
        if (acceptedTypes.isEmpty()) return true;
        if (actualMimeType == null || actualMimeType.trim().isEmpty()) return acceptedTypes.contains("*/*");
        for (String acceptedType : acceptedTypes) {
            if (matchesAcceptedMimeType(actualMimeType, acceptedType)) return true;
        }
        return false;
    }

    /** 文件选择结果只接受带 authority 的 content URI。 */
    static boolean isAllowedContentUri(String scheme, String authority) {
        return "content".equalsIgnoreCase(scheme) && authority != null && !authority.trim().isEmpty();
    }

    /** 单个文件选择事务；originSnapshot 保存配置 URL，所有检查都只比较其严格 origin。 */
    static final class FileChooserState {
        private String originSnapshot;
        private boolean pickerInFlight;

        boolean begin(String configuredUrl) {
            if (isBusy() || !isSafeHttpUrl(configuredUrl)) return false;
            originSnapshot = configuredUrl;
            return true;
        }

        boolean isBusy() {
            return originSnapshot != null || pickerInFlight;
        }

        boolean isAuthorized(String topLevelUrl, String configuredUrl) {
            return originSnapshot != null
                    && sameOrigin(originSnapshot, topLevelUrl)
                    && sameOrigin(originSnapshot, configuredUrl);
        }

        boolean markPickerInFlight(String topLevelUrl, String configuredUrl) {
            if (pickerInFlight || !isAuthorized(topLevelUrl, configuredUrl)) return false;
            pickerInFlight = true;
            return true;
        }

        boolean isPickerInFlight() {
            return pickerInFlight;
        }

        void pickerStartFailed() {
            pickerInFlight = false;
        }

        boolean complete(String topLevelUrl, String configuredUrl) {
            if (!pickerInFlight || originSnapshot == null) return false;
            boolean authorized = isAuthorized(topLevelUrl, configuredUrl);
            clear();
            return authorized;
        }

        void cancel() {
            clear();
        }

        private void clear() {
            originSnapshot = null;
            pickerInFlight = false;
        }
    }

    /** HTML 转义：错误页要把地址原样显示出来，不能让地址里的尖括号变成标签。 */
    private static String escapeHtml(String s) {
        StringBuilder b = new StringBuilder(s.length() + 16);
        for (int i = 0; i < s.length(); i += 1) {
            char c = s.charAt(i);
            switch (c) {
                case '&': b.append("&amp;"); break;
                case '<': b.append("&lt;"); break;
                case '>': b.append("&gt;"); break;
                case '"': b.append("&quot;"); break;
                case '\'': b.append("&#39;"); break;
                default: b.append(c);
            }
        }
        return b.toString();
    }

    /* ------------------------------------------------------------------ */
    /* 拍照 / 选图                                                         */
    /* ------------------------------------------------------------------ */

    /** 组装拍照意图；路径放在应用私有的 shared/，不需要存储权限。 */
    private Intent buildCaptureIntent() {
        try {
            File dir = FileStoreProvider.sharedDir(this);
            if (!dir.exists() && !dir.mkdirs()) return null;
            pruneCaptures(dir);

            File out = new File(dir, "capture-" + System.currentTimeMillis() + ".jpg");
            Uri uri = FileStoreProvider.uriFor(this, out);

            Intent intent = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
            intent.putExtra(MediaStore.EXTRA_OUTPUT, uri);
            intent.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            if (intent.resolveActivity(getPackageManager()) == null) return null;

            cameraUri = uri;
            return intent;
        } catch (Exception e) {
            Log.w(TAG, "cannot build capture intent", e);
            return null;
        }
    }

    /** 只留最近几张拍照临时文件，盗空间也不会无限长。 */
    private void pruneCaptures(File dir) {
        try {
            File[] files = dir.listFiles((d, name) -> name.startsWith("capture-"));
            if (files == null || files.length <= KEEP_CAPTURES) return;
            java.util.Arrays.sort(files, (a, b) -> Long.compare(b.lastModified(), a.lastModified()));
            for (int i = KEEP_CAPTURES; i < files.length; i += 1) {
                //noinspection ResultOfMethodCallIgnored
                files[i].delete();
            }
        } catch (Exception e) {
            Log.w(TAG, "prune captures failed", e);
        }
    }

    /** 把 HTML accept 值收敛为 Android picker 可识别的 MIME 列表；无效的非空过滤器拒绝。 */
    private ArrayList<String> resolveAcceptTypes(String[] rawTypes) {
        ArrayList<String> accepted = new ArrayList<>();
        if (rawTypes == null) return accepted;
        boolean requestedFilter = false;
        for (String raw : rawTypes) {
            if (raw == null) continue;
            for (String part : raw.split(",")) {
                String value = part.trim().toLowerCase(Locale.ROOT);
                if (value.isEmpty()) continue;
                requestedFilter = true;
                if (value.startsWith(".")) {
                    value = MimeTypeMap.getSingleton().getMimeTypeFromExtension(value.substring(1));
                    if (value == null) continue;
                }
                if (!isValidMimeType(value)) continue;
                if (!accepted.contains(value)) accepted.add(value);
            }
        }
        if (requestedFilter && accepted.isEmpty()) return null;
        if (accepted.contains("*/*")) {
            accepted.clear();
            accepted.add("*/*");
        }
        return accepted;
    }

    private static boolean isValidMimeType(String value) {
        return "*/*".equals(value)
                || value.matches("[a-z0-9!#$&^_.+\\-]+/(?:[a-z0-9!#$&^_.+\\-]+|\\*)");
    }

    private boolean acceptsImage(ArrayList<String> acceptedTypes) {
        if (acceptedTypes.isEmpty()) return true;
        for (String type : acceptedTypes) {
            if ("*/*".equals(type) || type.startsWith("image/")) return true;
        }
        return false;
    }

    /** 仅当页面明确只要求图片（如 #pickGallery 的 image/*）时为真；文档混合类型仍走文件管理器。 */
    private static boolean acceptsOnlyImages(ArrayList<String> acceptedTypes) {
        if (acceptedTypes == null || acceptedTypes.isEmpty()) return false;
        for (String type : acceptedTypes) {
            if (type == null || !type.startsWith("image/")) return false;
        }
        return true;
    }

    private Intent buildPickerIntent(ArrayList<String> acceptedTypes, boolean multiple) {
        if (acceptsOnlyImages(acceptedTypes)) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                Intent photoPicker = new Intent(MediaStore.ACTION_PICK_IMAGES);
                photoPicker.setType(acceptedTypes.size() == 1 ? acceptedTypes.get(0) : "image/*");
                if (multiple) {
                    int maxLimit = 10;
                    try {
                        maxLimit = Math.max(2, Math.min(10, MediaStore.getPickImagesMaxLimit()));
                    } catch (Throwable ignored) {
                    }
                    photoPicker.putExtra(MediaStore.EXTRA_PICK_IMAGES_MAX, maxLimit);
                }
                if (photoPicker.resolveActivity(getPackageManager()) != null) {
                    return photoPicker;
                }
            }
            // 无系统 PhotoPicker 时优先 ACTION_PICK（避开 DocumentsUI 抢默认），可直达系统图库多选；
            // 不包 createChooser 让用户可点一次「始终使用图库」，之后一键进相册。
            String imageMime = acceptedTypes.size() == 1 ? acceptedTypes.get(0) : "image/*";
            Intent galleryPick = new Intent(Intent.ACTION_PICK);
            galleryPick.setDataAndType(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, imageMime);
            if (acceptedTypes.size() > 1) {
                galleryPick.putExtra(Intent.EXTRA_MIME_TYPES, acceptedTypes.toArray(new String[0]));
            }
            galleryPick.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            if (multiple) galleryPick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
            if (galleryPick.resolveActivity(getPackageManager()) != null) {
                return galleryPick;
            }
            Intent getContent = new Intent(Intent.ACTION_GET_CONTENT);
            getContent.addCategory(Intent.CATEGORY_OPENABLE);
            getContent.setType(imageMime);
            if (acceptedTypes.size() > 1) {
                getContent.putExtra(Intent.EXTRA_MIME_TYPES, acceptedTypes.toArray(new String[0]));
            }
            getContent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            if (multiple) getContent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
            return Intent.createChooser(getContent, "选择图片");
        }

        Intent pick = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        pick.addCategory(Intent.CATEGORY_OPENABLE);
        if (acceptedTypes.isEmpty()) {
            pick.setType("*/*");
        } else if (acceptedTypes.size() == 1) {
            pick.setType(acceptedTypes.get(0));
        } else {
            pick.setType("*/*");
            pick.putExtra(Intent.EXTRA_MIME_TYPES, acceptedTypes.toArray(new String[0]));
        }
        pick.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        if (multiple) pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        return Intent.createChooser(pick, "选择文件");
    }

    private void launchFileChooser(WebChromeClient.FileChooserParams params, ArrayList<String> acceptedTypes) {
        String topLevelUrl = web == null ? null : web.getUrl();
        if (errorPageShown || !fileChooserState.isAuthorized(topLevelUrl, startUrl)) {
            finishFileChooser(null);
            Toast.makeText(this, "页面来源已变化，已取消文件选择", Toast.LENGTH_LONG).show();
            return;
        }

        boolean multiple = params != null
                && params.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE;
        if (params != null && params.isCaptureEnabled() && acceptsImage(acceptedTypes)) {
            Intent capture = buildCaptureIntent();
            if (capture != null) {
                if (!fileChooserState.markPickerInFlight(web == null ? null : web.getUrl(), startUrl)) {
                    finishFileChooser(null);
                    return;
                }
                try {
                    startActivityForResult(capture, REQ_FILE_CHOOSER);
                    return;
                } catch (Exception e) {
                    fileChooserState.pickerStartFailed();
                    Log.w(TAG, "camera intent failed, falling back to picker", e);
                    cameraUri = null;
                }
            }
        }

        Intent chooser = buildPickerIntent(acceptedTypes, multiple);
        if (!fileChooserState.markPickerInFlight(web == null ? null : web.getUrl(), startUrl)) {
            finishFileChooser(null);
            return;
        }
        try {
            startActivityForResult(chooser, REQ_FILE_CHOOSER);
        } catch (Exception e) {
            fileChooserState.pickerStartFailed();
            Log.w(TAG, "no file picker available", e);
            finishFileChooser(null);
            Toast.makeText(this, "没有可用的文件选择器", Toast.LENGTH_LONG).show();
        }
    }

    private Uri[] filterAcceptedFiles(Uri[] result, ArrayList<String> acceptedTypes) {
        if (result == null || acceptedTypes == null) return null;
        for (Uri uri : result) {
            if (uri == null || !isAllowedContentUri(uri.getScheme(), uri.getAuthority())) return null;
            if (acceptedTypes.isEmpty()) continue;
            String actualMimeType;
            try {
                actualMimeType = getContentResolver().getType(uri);
            } catch (Exception e) {
                actualMimeType = null;
            }
            if (!acceptsFileMimeType(actualMimeType, acceptedTypes)) return null;
        }
        return result;
    }

    private void finishFileChooser(Uri[] result) {
        Uri[] delivered = filterAcceptedFiles(result, pendingAcceptTypes);
        if (result != null && delivered == null) {
            Toast.makeText(this, "所选文件类型或 URI 与页面要求不匹配", Toast.LENGTH_LONG).show();
        }
        fileChooserState.cancel();
        ValueCallback<Uri[]> callback = fileCallback;
        fileCallback = null;
        pendingAcceptTypes = null;
        cameraUri = null;
        if (callback != null) callback.onReceiveValue(delivered);
    }

    private void handleDownloadStart(String url, String userAgent, String contentDisposition, String mimeType) {
        if (errorPageShown || web == null || !sameOrigin(web.getUrl(), startUrl)
                || !isWorkspaceContentUrl(url, startUrl)) {
            Toast.makeText(this, "只允许下载同源 workspace content 文件", Toast.LENGTH_LONG).show();
            return;
        }
        // 下载地址形如 /api/mobile/workspace/content?mountId=...&name=xxx.docx；
        // WebView 给的 contentDisposition 常年是空的，guessFileName 只能把末段猜成
        // content-<uuid>.bin，所以先认 name 参数，拿不到再退回原来那套。
        String fromQuery = downloadFileNameFromQuery(url);
        String suggested = fromQuery != null
                ? fromQuery
                : android.webkit.URLUtil.guessFileName(url, contentDisposition, mimeType);
        String safeName = sanitizeDownloadFileName(suggested);
        if (safeName == null) {
            Toast.makeText(this, "下载文件名无效", Toast.LENGTH_LONG).show();
            return;
        }
        final Uri target = Uri.parse(url);
        final String ua = userAgent;
        final String mime = mimeType;
        // 冲突判定要查 DownloadManager 全表（无 LIMIT，几十上百条记录）再逐个 File.exists，
        // 全是同步 IO；它刚好发生在用户点「下载」的那一刻，放 UI 线程会在下载记录多时卡一下。
        // 挪到后台算文件名，算完再回主线程弹确认框。
        downloadNameWorker.execute(() -> {
            String resolved = uniqueDownloadFileName(safeName,
                    Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS),
                    knownDownloadNames());
            runOnUiThread(() -> {
                if (isFinishing() || isDestroyed()) return;
                showDownloadConfirm(target, resolved, ua, mime);
            });
        });
    }

    /** 文件名算好之后的确认框与入队。只在主线程调。 */
    private void showDownloadConfirm(Uri target, String fileName, String userAgent, String mimeType) {
        if (fileName == null) {
            Toast.makeText(this, "下载文件名无效", Toast.LENGTH_LONG).show();
            return;
        }
        String scheme = target.getScheme() == null ? "" : target.getScheme();
        String message = "来源主机：" + target.getHost() + "\n拟保存为：" + fileName
                + "\n若与其他应用保存的文件重名，请以系统下载结果为准。";
        if ("http".equalsIgnoreCase(scheme)) {
            message += "\nHTTP 未加密，文件可能被同一网络中的设备查看或篡改。";
        }
        final boolean dark = isDarkTheme();
        AlertDialog dialog = new AlertDialog.Builder(this, dialogThemeRes(dark))
                .setTitle("确认下载")
                .setMessage(message)
                .setCancelable(true)
                .setPositiveButton("下载", (d, which) -> enqueueWorkspaceDownload(target, userAgent, mimeType, fileName))
                .setNegativeButton("取消", null)
                .create();
        applyDialogWindowSurface(dialog, new DialogPalette(dark));
        dialog.setOnShowListener((d) -> styleSimpleAlertDialog(dialog, dark));
        dialog.show();
    }

    /**
     * 从 URL 的 name 查询参数取文件名，并过一遍与本地一致的清洗。
     *
     * 用 java.net.URI + URLDecoder 而不是 android.net.Uri：这段逻辑是纯 JDK 的，
     * 能在裸 JVM 上被测试抽取执行，测的就是真正进包的那几行代码。
     */
    static String downloadFileNameFromQuery(String rawUrl) {
        if (rawUrl == null || rawUrl.isEmpty()) return null;
        try {
            URI uri = new URI(rawUrl);
            String query = uri.getRawQuery();
            if (query == null || query.isEmpty()) return null;
            for (String pair : query.split("&")) {
                int eq = pair.indexOf('=');
                if (eq <= 0) continue;
                if (!"name".equals(pair.substring(0, eq))) continue;
                String decoded = URLDecoder.decode(pair.substring(eq + 1), "UTF-8");
                return sanitizeDownloadFileName(decoded);
            }
            return null;
        } catch (Exception e) {
            return null;
        }
    }

    private void enqueueWorkspaceDownload(Uri target, String userAgent, String mimeType, String fileName) {
        if (errorPageShown || web == null || !sameOrigin(web.getUrl(), startUrl)
                || !isWorkspaceContentUrl(target.toString(), startUrl)) {
            Toast.makeText(this, "页面来源已变化，已取消下载", Toast.LENGTH_LONG).show();
            return;
        }
        try {
            DownloadManager manager = (DownloadManager) getSystemService(DOWNLOAD_SERVICE);
            if (manager == null) throw new IllegalStateException("DownloadManager unavailable");
            DownloadManager.Request request = new DownloadManager.Request(target);
            request.setTitle(fileName);
            request.setDescription("来自 " + target.getHost());
            request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName);
            if (isValidMimeType(mimeType == null ? "" : mimeType.toLowerCase(Locale.ROOT))) {
                request.setMimeType(mimeType);
            }
            String cookie = CookieManager.getInstance().getCookie(target.toString());
            if (cookie != null && !cookie.isEmpty()) request.addRequestHeader("Cookie", cookie);
            if (isSafeHeaderValue(userAgent, 512)) request.addRequestHeader("User-Agent", userAgent);
            manager.enqueue(request);
            Toast.makeText(this, "已加入下载列表", Toast.LENGTH_LONG).show();
        } catch (Exception e) {
            Log.w(TAG, "download enqueue failed");
            Toast.makeText(this, "下载未能启动", Toast.LENGTH_LONG).show();
        }
    }

    private static boolean isSafeHeaderValue(String value, int maxLength) {
        if (value == null || value.isEmpty() || value.length() > maxLength) return false;
        for (int i = 0; i < value.length(); i += 1) {
            char c = value.charAt(i);
            if (c < 0x20 || c == 0x7f) return false;
        }
        return true;
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode != REQ_FILE_CHOOSER) {
            super.onActivityResult(requestCode, resultCode, data);
            return;
        }

        if (!fileChooserState.isPickerInFlight()) {
            super.onActivityResult(requestCode, resultCode, data);
            return;
        }
        boolean sameOriginAtDelivery = fileChooserState.complete(
                web == null ? null : web.getUrl(), startUrl);
        Uri[] result = null;
        if (sameOriginAtDelivery && resultCode == RESULT_OK) {
            ClipData clip = data == null ? null : data.getClipData();
            if (clip != null && clip.getItemCount() > 0) {
                result = new Uri[clip.getItemCount()];
                for (int i = 0; i < clip.getItemCount(); i += 1) {
                    result[i] = clip.getItemAt(i).getUri();
                }
            } else if (data != null && data.getData() != null) {
                result = new Uri[]{data.getData()};
            } else if (cameraUri != null) {
                // 相机 App 把结果写进了我们给的 Uri，不回传 data
                result = new Uri[]{cameraUri};
            }
        }
        if (!sameOriginAtDelivery) result = null;
        finishFileChooser(result);
    }

    /* ------------------------------------------------------------------ */
    /* 返回键                                                              */
    /* ------------------------------------------------------------------ */

    /**
     * API 33+ 注册系统返回回调。
     *
     * targetSdk 36 + Android 16 默认走预测性返回，KEYCODE_BACK 不再派发到 onKeyDown()；
     * 只留 onKeyDown 的话新机型上返回键会直接变成「退出 App」。33 以下没有这个 API，
     * 继续走 onKeyDown。两条路只会有一条被调用，不会重复处理同一次返回。
     */
    private void installBackDispatcher() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return;
        try {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::askWebToGoBack);
        } catch (Exception e) {
            Log.w(TAG, "onBackInvokedDispatcher unavailable, falling back to onKeyDown", e);
        }
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK) {
            if (event.getRepeatCount() == 0) askWebToGoBack();
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    /**
     * 先问网页能不能往上退一步（聊天 → 列表），退不动才走原来的退出策略。
     *
     * 不能直接看 canGoBack()：聊天界面是 SPA，历史里只有一条记录，它恒为 false。
     * evaluateJavascript 是异步的，结果在回调里处理；连按时用序号把旧答复作废。
     */
    private void askWebToGoBack() {
        if (urlDialog != null && urlDialog.isShowing()) {
            resetBackExitConfirm();
            urlDialog.dismiss();                 // 地址对话框开着时，返回键等于取消
            return;
        }
        if (foreignPageDialog != null && foreignPageDialog.isShowing()) {
            resetBackExitConfirm();
            foreignPageDialog.dismiss();         // 「不是 Hana 的页面」对话框同理
            return;
        }
        if (web == null) {
            finish();
            return;
        }
        final int seq = ++backSeq;
        try {
            web.evaluateJavascript(JS_BACK, (value) -> {
                if (seq != backSeq) return;      // 期间又按了一下，这次答复作废
                leaveOrFinish("true".equals(value));
            });
        } catch (Exception e) {
            Log.w(TAG, "evaluateJavascript failed", e);
            if (seq == backSeq) leaveOrFinish(false);   // 答不出来就算没退
        }
    }

    /**
     * 返回键决策表（纯 Java，可被裸 JVM 测试直接验证）。
     *
     * 顺序就是优先级：网页自己退了 → 什么都不做；错误页（我们自己 render 的）→ 退出；
     * 有可退历史 → 退历史；确认是 Hana 的页面 → 退出；其余 → 问用户。
     *
     * pageIsHana 是三态：只有 Boolean.TRUE 才允许直接退出；false（别人的页面）和
     * null（还没查到 / 查不到）都落到 BACK_ASK，不能当成「可以退出了」。
     */
    static String backAction(boolean webHandled, boolean errorPageShown,
                             boolean canGoBack, Boolean pageIsHana) {
        if (webHandled) return BACK_NONE;
        if (errorPageShown) return BACK_FINISH;
        if (canGoBack) return BACK_GO_BACK;
        if (Boolean.TRUE.equals(pageIsHana)) return BACK_FINISH;
        return BACK_ASK;
    }

    /**
     * 两次返回的时间窗判断（纯 Java，可被裸 JVM 测试直接执行）。
     * lastPressedAtMs < 0 表示未按下过或已重置，避免刚开机 elapsedRealtime < 2000ms 时误判。
     */
    static boolean isWithinBackExitWindow(long nowMs, long lastPressedAtMs) {
        return lastPressedAtMs >= 0L && nowMs >= lastPressedAtMs
                && (nowMs - lastPressedAtMs) <= BACK_EXIT_WINDOW_MS;
    }

    private void resetBackExitConfirm() {
        lastBackExitPressedAt = -1L;
        if (backExitToast != null) {
            backExitToast.cancel();
            backExitToast = null;
        }
    }

    private void confirmBackExit() {
        long now = SystemClock.elapsedRealtime();
        if (isWithinBackExitWindow(now, lastBackExitPressedAt)) {
            resetBackExitConfirm();
            finish();
            return;
        }
        lastBackExitPressedAt = now;
        if (backExitToast != null) backExitToast.cancel();
        backExitToast = Toast.makeText(this, "再按一次退出 Hana", Toast.LENGTH_SHORT);
        backExitToast.show();
    }

    /**
     * 原生「可回退」只认一种历史：当前配置地址同源的有效 HTTP(S) 页面。
     *
     * WebView 的历史可能包含设置页、空白页或用户换过的旧接入地址，
     * 甚至 about:blank / data: —— 退回去不是白屏就是别人的页面，比直接退出更难解释。
     * 所以 canGoBack() 只当粗筛，真正的判据是上一条 history item 的 origin；
     * 判定沿用 sameOrigin()（它内部走 isSafeHttpUrl，会拒掉 null、about:blank、data:、带 userinfo）。
     * 这里只收紧「有没有可退历史」，backAction() 的优先级顺序一个字不动。
     */
    private boolean canGoBackWithinOrigin() {
        if (web == null || startUrl == null || !web.canGoBack()) return false;
        WebBackForwardList history = web.copyBackForwardList();
        if (history == null) return false;
        int index = history.getCurrentIndex();
        if (index <= 0) return false;
        WebHistoryItem previous = history.getItemAtIndex(index - 1);
        if (previous == null) return false;
        return sameOrigin(previous.getUrl(), startUrl);
    }

    /** 按决策表执行副作用；判断本身在 backAction()，这里只负责做。 */
    private void leaveOrFinish(boolean webHandled) {
        String action = backAction(webHandled, errorPageShown,
                canGoBackWithinOrigin(), pageIsHana);
        if (BACK_GO_BACK.equals(action)) {
            resetBackExitConfirm();
            if (web != null) web.goBack();
            return;
        }
        if (BACK_FINISH.equals(action)) {
            confirmBackExit();
            return;
        }
        if (BACK_ASK.equals(action)) {
            resetBackExitConfirm();
            promptForForeignPage();
            return;
        }
        // BACK_NONE：网页自己退了一步，重置退出确认窗口
        resetBackExitConfirm();
    }

    /* ------------------------------------------------------------------ */
    /* 回合完成通知（平台原生 Notification，不引 androidx）                  */
    /* ------------------------------------------------------------------ */

    /**
     * 建通知通道。API 26+ 每进程建一次就够，重复建是幂等的（同 ID 只会更新，不会覆盖
     * 用户后来改过的设置）。
     *
     * 重要性用 IMPORTANCE_HIGH：弹横幅 + 提示音。
     *
     * 原来是 DEFAULT：只入通知栏、不弹横幅。真机实测结果是「回复跑完了，屏幕上
     * 什么也不发生」，使用者自然当成没通知。完成提醒属于「值得看一眼」的事，该弹。
     */
    private void ensureNotificationChannel() {
        if (notificationChannelReady) return;
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm == null) return;
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID_TURNS, CHANNEL_NAME_TURNS, NotificationManager.IMPORTANCE_HIGH);
        channel.setDescription("一轮回复跑完时提醒一声；应用在前台时不发");
        // 锁屏上不展开正文：正文本来只有一句「回复已完成」，多设一层更稳。
        channel.setLockscreenVisibility(Notification.VISIBILITY_PRIVATE);
        channel.setShowBadge(true);
        nm.createNotificationChannel(channel);
        // 旧渠道还留着会在系统设置里多一条，顺手删掉
        try {
            nm.deleteNotificationChannel(CHANNEL_ID_TURNS_LEGACY);
        } catch (Throwable ignored) {
            // 删不掉不影响新渠道
        }
        notificationChannelReady = true;
    }

    /**
     * 弹一条「回复完成」。
     *
     * 标题是助手名，正文只说「完成了 / 被截断」——绝不塞正文摘要：锁屏上通知内容
     * 是旁人看得见的。前台且有焦点时不发，用户在别的应用里才发。
     * session / path 是这一轮的会话坐标（至少一个非空）：塞进通知 extra，点开时
     * 由壳转投给页面落到对应会话；页面找不到时只提示，不会崩。
     */
    private void showTurnNotification(String title, String body, String session, String path) {
        if (activityResumed && windowFocused) {
            Log.i(TAG, "turn notification skipped: foreground");
            return;
        }
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm == null) return;
        if (!nm.areNotificationsEnabled()) {          // 用户在系统设置里把通知关了
            Log.i(TAG, "turn notification skipped: disabled");
            return;
        }
        ensureNotificationChannel();

        String safeTitle = clampNotificationText(title, NOTIFICATION_TITLE_MAX);
        String safeBody = clampNotificationText(body, NOTIFICATION_BODY_MAX);
        if (safeTitle.isEmpty()) safeTitle = getString(R.string.app_name);
        if (safeBody.isEmpty()) safeBody = "回复已完成";

        // 点通知就回到原来的任务（launchMode=singleTask + SINGLE_TOP，不会重开一栈）。
        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        // 把这一轮的会话坐标塞进 extra：点开通知时壳才知道要落到哪个会话，而不是停在首页。
        // 两个坐标都带（arm 时也是这么收的），页面侧按 id 优先、路径兜底去匹配。
        if (session != null && !session.isEmpty()) open.putExtra(EXTRA_OPEN_SESSION, session);
        if (path != null && !path.isEmpty()) open.putExtra(EXTRA_OPEN_PATH, path);
        PendingIntent tap = PendingIntent.getActivity(this, 0, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Notification notification = new Notification.Builder(this, CHANNEL_ID_TURNS)
                .setSmallIcon(R.drawable.ic_launcher_bot)
                .setContentTitle(safeTitle)
                .setContentText(safeBody)
                .setAutoCancel(true)
                .setShowWhen(true)
                .setContentIntent(tap)
                .build();
        try {
            nm.notify(NOTIFICATION_ID_TURN, notification);
            Log.i(TAG, "turn notification posted");
        } catch (Throwable t) {
            // 个别机型上通知服务会拒（通道被删、通知被系统静音）；不能因此崩掉壳
            Log.w(TAG, "turn notification failed", t);
        }
    }

    /* ------------------------------------------------------------------ */
    /* 回合状态兜底（WebView 被冻结时也要报一声）                            */
    /* ------------------------------------------------------------------ */

    /**
     * 页面把「这一轮」交给壳盯。
     *
     * 为什么需要它：App 切到后台后 WebView 会被系统冻结，页面的定时器、WS 回调、通知逻辑
     * 全部停摆——「回复完成」那条通知就永远发不出去。壳不在冻结范围里，所以由它每
     * TURN_WATCH_INTERVAL_MS 问一次网关「这个会话还在跑吗」，看见「在跑 → 不跑了」就替页面弹。
     *
     * 页面会主动 disarm（它自己醒了、用户回来了、或者用户按了停止），
     * 但壳也得自己收尾：忘记 disarm 的情形（页面被杀、卡死）靠 TURN_WATCH_MAX_MS 兜底。
     */
    private void armTurnWatch(JSONObject msg) {
        String session = normalizeTurnSession(msg.optString("session", ""));
        String path = normalizeTurnSession(msg.optString("path", ""));
        if (session == null && path == null) {
            Log.w(TAG, "arm dropped: bad session");
            return;
        }
        String origin = originOf(startUrl);
        if (origin == null) {
            // 地址本身不合法：盯不了，也不能拿一个猜出来的 origin 去发请求。
            Log.w(TAG, "arm dropped: bad start url");
            return;
        }
        turnWatchRound += 1;
        turnWatchSession = session == null ? "" : session;
        turnWatchPath = path == null ? "" : path;
        turnWatchTitle = clampNotificationText(msg.optString("title", ""), NOTIFICATION_TITLE_MAX);
        turnWatchStartedAt = SystemClock.elapsedRealtime();
        turnWatchSawBusy = false;
        turnWatchNotedInferred = false;
        turnWatchSampleSeq = 0;
        turnWatchAppliedSeq = 0;
        turnWatchPollTicks = 0;
        turnWatchOrigin = origin;
        // cookie 在这里（主线程、前台）读一次，轮询线程直接用，不从 worker 里碰 CookieManager。
        try {
            turnWatchCookie = CookieManager.getInstance().getCookie(startUrl);
            if (turnWatchCookie == null) turnWatchCookie = "";
        } catch (Throwable t) {
            // 读不到就留空：这一轮请求会拿不到登录态，401 会把它收掉，下一轮重读
            turnWatchCookie = "";
            Log.w(TAG, "turn watch: cookie read failed");
        }
        // 只记长度：会话 id / 路径本身不进 logcat。
        Log.i(TAG, "turn watch armed (id " + turnWatchSession.length()
                + " chars, path " + turnWatchPath.length() + " chars)");
        // 先把进程钉住，再排第一拍：OEM 的冻结管理器在切后台约 20 秒后动手，
        // 服务晚一步起来，前面那几拍就已经睡死在里面了。
        startTurnWatchService();
        // 诊断心跳跟这一轮盯梢同生共死：起在 arm、停在 disarm / 销毁。
        startDiagHeartbeat();
        scheduleTurnWatchTick(turnWatchRound, TURN_WATCH_FIRST_DELAY_MS);
    }

    /**
     * 停掉盯梢。重复调用无害，任何时候都能叫：页面说结束了、人回到前台、上限到点、销毁。
     *
     * 代次 +1 是关键：已经飞出去的那一拍回来时已经不认识自己了，不会把通知补发一次。
     */
    private void disarmTurnWatch(String reason) {
        turnWatchRound += 1;
        if (turnWatchTick != null && bridgeHandler != null) {
            bridgeHandler.removeCallbacks(turnWatchTick);
        }
        turnWatchTick = null;
        if (turnWatchSession != null) {
            Log.i(TAG, "turn watch disarmed: " + reason);
        }
        turnWatchSession = null;
        turnWatchPath = "";
        turnWatchTitle = "";
        turnWatchSawBusy = false;
        turnWatchSampleSeq = 0;
        turnWatchAppliedSeq = 0;
        turnWatchPollTicks = 0;
        turnWatchOrigin = "";
        // 诊断线程先停：不跟着这一轮一起结束的话，它会一直按 10 秒打下去。
        stopDiagHeartbeat();
        // 不再盯了就别占着前台：系统给的「不会被冻」的待遇要跟着需要一起结束。
        stopTurnWatchService();
    }

    /**
     * 叫保活服务起来。
     *
     * 它只负责活着（见 TurnWatchService），判断全在 tick/round/arm 这套里，
     * 所以起不来也只是退回原来的行为：Handler 照排，代价是长任务在后台还可能被冻住。
     */
    private void startTurnWatchService() {
        try {
            // 每次都叫一遍，不用本地标志拦：服务里 onStartCommand 会把兜底计时器往后推，
            // 于是「重新 arm」也跟前一次一样新鲜（一轮本来就只 arm 一次，多一次 binder 调用无感）。
            // minSdk 26，startForegroundService 直接可用，不必为老系统留 startService 分支。
            startForegroundService(new Intent(this, TurnWatchService.class));
            turnWatchServiceRunning = true;
        } catch (Throwable t) {
            // Android 12+ 的后台启动限制（ForegroundServiceStartNotAllowedException）、
            // 通知被整体关掉、服务被禁用或被设备管理策略挡住都会在这里抛。
            // 「提醒不到」不值得把整个壳带崩：记一笔，纯 Handler 轮询继续跑。
            Log.w(TAG, "turn watch service start failed", t);
        }
    }

    /** 停保活服务。没起过就直接返回；已经停掉的再停一次也无害。 */
    private void stopTurnWatchService() {
        if (!turnWatchServiceRunning) return;
        turnWatchServiceRunning = false;
        try {
            stopService(new Intent(this, TurnWatchService.class));
        } catch (Throwable t) {
            Log.w(TAG, "turn watch service stop failed", t);
        }
    }

    /* ------------------------------------------------------------------ */
    /* 诊断：独立心跳线程（只看时钟，不碰业务）                              */
    /* ------------------------------------------------------------------ */

    /**
     * 起诊断心跳线程。只在 debuggable 包里真起；重复调用不叠加线程。
     *
     * 为什么需要它：主线程 tick 一停，logcat 里只剩「没有日志」这一条线索，分不清
     * 「tick 没被调度」「主线程卡住」还是「整个进程被系统冻住」。另起一条线程按固定节拍
     * 打心跳，就能把故障位置分开：心跳还在、主线程不动 → 主线程停顿；心跳也停 → 进程/系统层面。
     *
     * 它只读时钟和 volatile 字段：不碰 WebView、不改业务状态、不发通知。
     */
    private void startDiagHeartbeat() {
        if (!isDebuggableBuild()) return;      // release 包里这段分支永远不进
        if (diagThread != null && diagThread.isAlive()) return;   // 已经在跑：重复 arm 不再起第二条
        diagLastMainProgressAt = SystemClock.elapsedRealtime();
        diagRound += 1;
        final int round = diagRound;
        Thread thread = new Thread(() -> runDiagLoop(round), "hana-diag-heartbeat");
        thread.setDaemon(true);
        diagThread = thread;
        thread.start();
        Log.i(TAG, "diag heartbeat start round=" + round
                + " interval=" + DIAG_HEARTBEAT_INTERVAL_MS + " stall=" + DIAG_STALL_MS);
    }

    /** 停诊断心跳。任何时候都能叫：disarm、销毁、重复调用都无害。 */
    private void stopDiagHeartbeat() {
        Thread thread = diagThread;
        diagThread = null;
        diagRound += 1;                 // 让还在跑的那条线程看到代次变了
        if (thread == null) return;
        thread.interrupt();             // 叫醒 sleep：不用等它自然醒
        Log.i(TAG, "diag heartbeat stopped; round=" + diagRound);
    }

    /**
     * 心跳循环：每 DIAG_HEARTBEAT_INTERVAL_MS 采一次。
     * 代次一变就退出，所以 disarm 之后不会再采样一次。
     */
    private void runDiagLoop(int round) {
        int dumps = 0;
        while (round == diagRound) {
            try {
                Thread.sleep(DIAG_HEARTBEAT_INTERVAL_MS);
            } catch (InterruptedException stopped) {
                return;
            }
            if (round != diagRound) return;
            try {
                dumps = diagSampleOnce(round, dumps);
            } catch (Throwable t) {
                // 采样自己炸了（栈数组过大、日志配额、理赔异常）：说一声再接着跳。
                // 线程静默死掉就等于把「心跳突然没了」和「进程被冻」混成同一种现象，
                // 而分清这两者正是这个线程存在的理由。
                Log.w(TAG, "diag sample failed round=" + round + " err=" + t.getClass().getName());
            }
        }
    }

    /**
     * 采一次样：先打心跳，再看主线程停了多少。
     *
     * @param dumps 本轮已经抓过几次栈；返回累计次数（判断留在心跳线程里做，不回主线程排队）
     */
    private int diagSampleOnce(int round, int dumps) {
        if (round != diagRound) return dumps;      // 已经停了：不再写任何日志
        long uptime = SystemClock.uptimeMillis();
        long elapsed = SystemClock.elapsedRealtime();
        long gap = elapsed - diagLastMainProgressAt;
        Log.i(TAG, "diag hb t=" + uptime + " e=" + elapsed + " round=" + round + " gap=" + gap);
        if (gap < DIAG_STALL_MS) return dumps;
        if (dumps >= DIAG_MAX_STACK_DUMPS) return dumps;
        Thread main = mainLooperThread();
        Log.i(TAG, "diag stall t=" + uptime + " e=" + elapsed + " round=" + round
                + " gap=" + gap + " main=" + (main == null ? "unknown" : String.valueOf(main.getState()))
                + " dump=" + (dumps + 1) + "/" + DIAG_MAX_STACK_DUMPS);
        if (main == null) return dumps + 1;
        StackTraceElement[] frames = main.getStackTrace();
        int shown = Math.min(frames.length, DIAG_MAX_FRAMES);
        for (int i = 0; i < shown; i += 1) {
            Log.i(TAG, "diag frame " + i + " " + frames[i]);
        }
        if (shown == 0) Log.i(TAG, "diag frame none (栈不可得)");
        return dumps + 1;
    }

    /** 主 Looper 线程；取不到返回 null（诊断不能因为取不到就抛）。 */
    private static Thread mainLooperThread() {
        Looper main = Looper.getMainLooper();
        return main == null ? null : main.getThread();
    }

    /** 系统装的这个包是不是 debuggable：和 enableWebContentsDebugging 同一个判据。 */
    private boolean isDebuggableBuild() {
        try {
            return (getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        } catch (Throwable t) {
            return false;               // 查不到就按 release 处理：诊断宁可不跑
        }
    }

    /** 排下一拍。只往主线程的 Handler 上排队：网络活另开线程，主线程不做阻塞事。 */
    private void scheduleTurnWatchTick(int round, long delayMs) {
        if (bridgeHandler == null || turnWatchSession == null) return;
        turnWatchTick = () -> {
            if (round != turnWatchRound) return;          // 已经被 disarm / 重新 arm
            turnWatchTick = null;
            if (SystemClock.elapsedRealtime() - turnWatchStartedAt >= TURN_WATCH_MAX_MS) {
                disarmTurnWatch("max duration");
                return;
            }
            // 诊断心跳的观察点：主线程每跑一拍就在这里留一次时间戳，心跳线程据此算出
            // 「主线程停了多久」。放在这一拍的所有分支之前，满负载提前返回那几拍也算进展。
            diagLastMainProgressAt = SystemClock.elapsedRealtime();
            int inflight = turnWatchInFlight.get();
            // 先把下一拍排上，再发这一拍的请求。原来「先 poll 后排」有个致命顺序：
            // poll 一旦不返回（真机上主线程同步 IPC 被系统限制卡住过），下一拍永远排不上，
            // tick 链静默死亡——网关请求消失、页面 WS 也断，但没有任何 disarm 日志可查。
            scheduleTurnWatchTick(round, TURN_WATCH_INTERVAL_MS);
            if (inflight >= TURN_WATCH_MAX_INFLIGHT) {
                return;   // 上一拍还卡着，别叠线程
            }
            pollTurnState(round, turnWatchSession, turnWatchPath, turnWatchTitle);
        };
        bridgeHandler.postDelayed(turnWatchTick, Math.max(0L, delayMs));
    }

    /**
     * 按本轮已持续时间决定当前 tick 是否发起网络请求：
     * 前 30 秒每拍（5s）查一次，30~120 秒每 2 拍（10s），120 秒以上每 3 拍（15s）。
     */
    static boolean shouldPollOnTick(int tickIndex, long elapsedMs) {
        if (tickIndex <= 0 || elapsedMs < TURN_WATCH_FAST_WINDOW_MS) return true;
        if (elapsedMs < TURN_WATCH_MEDIUM_WINDOW_MS) return (tickIndex % 2) == 0;
        return (tickIndex % 3) == 0;
    }

    /** 排干并关闭非 200 响应流，让底层连接可以归还 keep-alive 连接池复用。 */
    private static void drainResponseStream(InputStream stream) {
        if (stream == null) return;
        try {
            byte[] buf = new byte[512];
            int remaining = TURN_WATCH_BODY_MAX;
            while (remaining > 0) {
                int n = stream.read(buf, 0, Math.min(buf.length, remaining));
                if (n < 0) break;
                remaining -= n;
            }
        } catch (Throwable ignored) {
        } finally {
            try {
                stream.close();
            } catch (Throwable ignored) {
            }
        }
    }

    /**
     * 问一次网关：这个会话还在跑吗。
     *
     * 失败（超时 / 401 / 解析不出）就当作「这一拍不知道」，等下一拍：
     * 网络抖动不能被当成「跑完了」，否则就是一条假通知。
     */
    private void pollTurnState(int round, String session, String path, String title) {
        int tick = turnWatchPollTicks;
        turnWatchPollTicks += 1;
        long elapsed = Math.max(0L, SystemClock.elapsedRealtime() - turnWatchStartedAt);
        if (!shouldPollOnTick(tick, elapsed)) return;

        // 第二道：切站之后 startUrl 已经换了，这一轮的 origin 还是旧的。宁可少一次通知，
        // 也不能拿旧站的 cookie 去问新站。正常路径上 startWithUrl 已经 disarm，走到这里是兜底。
        String liveOrigin = originOf(startUrl);
        if (turnWatchOrigin.isEmpty() || liveOrigin == null || !turnWatchOrigin.equals(liveOrigin)) {
            disarmTurnWatch("origin changed");
            return;
        }

        final String url = turnStateUrl(session, path);
        if (url == null) {
            disarmTurnWatch("bad start url");
            return;
        }
        turnWatchInFlight.incrementAndGet();
        // 序号在主线程分配（本方法只从 tick 里调），先于请求发出，所以「序号大」就等于「快照新」。
        final int seq = ++turnWatchSampleSeq;
        final String cookie = turnWatchCookie;
        try {
            turnWatchExecutor.execute(() -> {
                TurnSample busy = null;
                boolean unauthorized = false;
                boolean transportError = false;
                HttpURLConnection connection = null;
                try {
                    connection = (HttpURLConnection) URI.create(url).toURL().openConnection();
                    connection.setRequestMethod("GET");
                    connection.setInstanceFollowRedirects(false);
                    connection.setConnectTimeout(TURN_WATCH_TIMEOUT_MS);
                    connection.setReadTimeout(TURN_WATCH_TIMEOUT_MS);
                    connection.setUseCaches(false);
                    connection.setRequestProperty("Accept", "application/json");
                    if (cookie != null && !cookie.isEmpty()) {
                        connection.setRequestProperty("Cookie", cookie);
                    }
                    int code = connection.getResponseCode();
                    if (code == 401 || code == 403) {
                        unauthorized = true;
                        drainResponseStream(connection.getErrorStream());
                    } else if (code == 200) {
                        busy = readTurnSample(connection);
                    } else {
                        drainResponseStream(code >= 400 ? connection.getErrorStream() : connection.getInputStream());
                    }
                } catch (Throwable t) {
                    // 超时 / 网络断 / 解析失败：断开异常连接，这一拍不算数，等下一拍
                    transportError = true;
                } finally {
                    // 正常路径读完并关闭响应流即可归还 HttpURLConnection 连接池；仅异常路径主动 disconnect
                    if (connection != null && transportError) connection.disconnect();
                    turnWatchInFlight.decrementAndGet();
                }
                final TurnSample sample = busy;
                final boolean unauthenticated = unauthorized;
                runOnUiThread(() -> {
                    if (isFinishing() || isDestroyed() || round != turnWatchRound || turnWatchSession == null) return;
                    if (unauthenticated) {
                        // 登录态没了：再盯下去只会全是 401，交给下一轮 arm 重新试。
                        Log.w(TAG, "turn watch: unauthenticated");
                        disarmTurnWatch("unauthenticated");
                        return;
                    }
                    onTurnStateSample(round, seq, sample, title);
                });
            });
        } catch (RejectedExecutionException rejected) {
            turnWatchInFlight.decrementAndGet();
        }
    }

    /** 从 200 响应里取 `busy` 与 `explicit`。读不出 busy 就返回 null（当作不知道），绝不猜成 false。 */
    private TurnSample readTurnSample(HttpURLConnection connection) {
        InputStream stream = null;
        try {
            StringBuilder text = new StringBuilder(64);
            stream = connection.getInputStream();
            InputStreamReader reader = new InputStreamReader(stream, "UTF-8");
            char[] buffer = new char[512];
            int read;
            while ((read = reader.read(buffer)) >= 0) {
                text.append(buffer, 0, read);
                if (text.length() > TURN_WATCH_BODY_MAX) return null;
            }
            JSONObject body = new JSONObject(text.toString());
            Object raw = body.opt("busy");
            if (!(raw instanceof Boolean)) return null;
            // explicit 缺字段一律当作「推断空闲」：拿不准的时候不说话，只停盯梢。
            return new TurnSample((Boolean) raw, body.optBoolean("explicit", false));
        } catch (Throwable t) {
            return null;
        } finally {
            if (stream != null) {
                try {
                    stream.close();
                } catch (Throwable ignored) {
                    // 关不掉也不影响这一拍
                }
            }
        }
    }

    /**
     * 一拍结果的落点。只有「看见过在跑，现在不跑了」才算一轮完成：
     * 刚 arm 时网关可能还没记到这一轮（busy:false），不能拿它当完成。
     */
    /**
     * 这一拍样本值不值得处理。
     *
     * 两道闸：
     *   1. 代次（round）不对：arm / disarm 之后的迟到回执，整轮作废；
     *   2. 序号不比已处理的新：快照来自更早的时刻，晚到只因为连接或读取慢。
     *
     * 抽成静态纯函数是为了能在 JVM 里直接摆决策表，不用把整个 Activity 拉起来。
     */
    static boolean shouldApplyTurnSample(int round, int currentRound, int seq, int appliedSeq, boolean hasSession) {
        if (!hasSession) return false;
        if (round != currentRound) return false;
        return seq > appliedSeq;
    }

    /**
     * 一拍回合状态样本。
     *
     * `explicit` 是关键：网关回的 busy:false 有两种来源——真的收到了整轮终态帧，
     * 或者「分段结束后一直没有新帧」的推断空闲。只有前者能当完成通知的依据：
     * 一次跑三分钟的工具调用期间就是长时间没有任何帧，把推断空闲当完成就是假通知。
     */
    private static final class TurnSample {
        final Boolean busy;
        final boolean explicit;

        TurnSample(Boolean busy, boolean explicit) {
            this.busy = busy;
            this.explicit = explicit;
        }
    }

    /**
     * 一拍「不忙」的样本该怎么处理。
     *
     * 0 = 什么都不做（还没见过这一轮在跑，不能拿它当完成）
     * 1 = 见过在跑，但这是推断空闲：继续盯，不通知
     * 2 = 明确整轮终态：通知一次并收掉盯梢
     *
     * 抽成静态纯函数是为了能在 JVM 里摆完整三步（busy → 推断空闲 → 明确终态），
     * 不用把 Activity 拉起来。改这里的返回值就是在改壳的对外承诺。
     */
    static int turnIdleAction(boolean sawBusy, boolean explicit) {
        if (!sawBusy) return 0;
        return explicit ? 2 : 1;
    }

    private void onTurnStateSample(int round, int seq, TurnSample sample, String title) {
        // 迟到的回执、以及比已处理样本更旧的一拍都丢在此处。旧快照不拦会被 sawBusy 闩锁
        // 当成「刚跑完」——8 秒前的 idle 弹出一条假完成通知。
        // 空样本（没问出来）也要推进水位：它同样证明「这个时刻之前的状态已经知道了」。
        if (!shouldApplyTurnSample(round, turnWatchRound, seq, turnWatchAppliedSeq, turnWatchSession != null)) return;
        turnWatchAppliedSeq = seq;
        if (sample == null || sample.busy == null) return;                // 这一拍没问出来
        if (sample.busy) {
            turnWatchSawBusy = true;
            return;
        }

        final int action = turnIdleAction(turnWatchSawBusy, sample.explicit);
        if (action == 0) return;
        if (action == 1) {
            // 推断空闲：这次不通知，但**不收掉盯梢**。
            //
            // 分段跳过静默只是「暂时没动静」，真终态可能还没到。在这里 disarm 的话，
            // 手机在后台时原生已经停了，之后真终态到达也没人看——「宿主从未发终态」
            // 与「我们自己提前不看了」是两件事，不能混。继续查，上限由 TURN_WATCH_MAX_MS 管。
            // turnWatchSawBusy 保持为 true，所以后面真终态到了仍能通知且只通知一次。
            if (!turnWatchNotedInferred) {
                turnWatchNotedInferred = true;
                Log.i(TAG, "turn watch: inferred idle, keep watching (no explicit end frame yet)");
            }
            return;
        }

        String session = turnWatchSession.isEmpty() ? turnWatchPath : turnWatchSession;
        // 坐标要先抓出来：disarm 会把 turnWatch 字段清掉，而通知还要靠它们带会话。
        String watchSession = turnWatchSession;
        String watchPath = turnWatchPath;
        // 先停再发：一条 arm 最多弹一条；页面刚好也醒了的话，两边撞在同一通知 ID 上会收成一条。
        disarmTurnWatch("turn finished");
        Log.i(TAG, "turn watch: busy -> idle (explicit), notifying");
        // 正文只可能说「完成了」：网关只知道忙不忙，不知道被没被截断。
        showTurnNotification(title, "", watchSession, watchPath);
        announceTurnDone(session);
    }

    /** 告诉页面「这条通知壳已经弹了」，免得它醒过来再弹一遍。 */
    private void announceTurnDone(String session) {
        WebMessagePort port = bridgePort;
        if (port == null || !bridgeAcked) return;
        try {
            JSONObject payload = new JSONObject();
            payload.put("v", BRIDGE_PROTOCOL_VERSION);
            payload.put("action", "turnDone");
            payload.put("session", session == null ? "" : session);
            port.postMessage(new WebMessage(payload.toString()));
        } catch (Throwable t) {
            // 页面收不到只是可能多弹一条（同一 ID 会覆盖），不能因此崩掉壳
            Log.w(TAG, "turn done announce failed");
        }
    }

    /**
     * 回合状态端点的完整 URL。
     *
     * 基址只能是配置的接入地址的 origin：壳不去猜别的地址（否则一条报文就能把登录 Cookie
     * 带去任意主机）。两个坐标都带上：真机帧里常常只有 sessionPath，而页面能给的是 sessionId，
     * 只带一个就会有一边永远对不上（那次就收不到通知）。
     */
    private String turnStateUrl(String session, String path) {
        // 用这一轮 arm 时锁下的 origin，不读可变的 startUrl：切站之后两者会分家，
        // 拿新 origin 配旧 cookie 就是把旧站令牌送给新主机。
        String origin = turnWatchOrigin;
        if (origin == null || origin.isEmpty()) origin = originOf(startUrl);
        if (origin == null) return null;
        try {
            StringBuilder url = new StringBuilder(origin).append(TURN_STATE_PATH).append("?session=");
            url.append(URLEncoder.encode(session == null ? "" : session, "UTF-8"));
            if (path != null && !path.isEmpty()) {
                url.append("&path=").append(URLEncoder.encode(path, "UTF-8"));
            }
            return url.toString();
        } catch (Exception e) {
            return null;
        }
    }

    /**
     * 会话标识的清洗：去控制字符、去首尾空白，空了或超长就算没有。
     * 纯 Java（不碰 android.*），可被裸 JVM 测试直接执行。
     */
    static String normalizeTurnSession(String raw) {
        if (raw == null || raw.isEmpty()) return null;
        StringBuilder out = new StringBuilder(Math.min(raw.length(), TURN_WATCH_SESSION_MAX));
        for (int i = 0; i < raw.length() && out.length() < TURN_WATCH_SESSION_MAX; i += 1) {
            char c = raw.charAt(i);
            if (Character.isISOControl(c)) continue;
            out.append(c);
        }
        String text = out.toString().trim();
        return text.isEmpty() ? null : text;
    }

    /* ------------------------------------------------------------------ */
    /* 系统分享进来的文本                                                   */
    /* ------------------------------------------------------------------ */

    private static final class StagedShareMeta {
        final String token;
        final String name;
        final String mime;
        final long size;

        StagedShareMeta(String token, String name, String mime, long size) {
            this.token = token;
            this.name = name;
            this.mime = mime;
            this.size = size;
        }
    }

    private static final class StagedShareBlob {
        final File file;
        final String mime;
        final long createdAtMs;

        StagedShareBlob(File file, String mime, long createdAtMs) {
            this.file = file;
            this.mime = mime;
            this.createdAtMs = createdAtMs;
        }
    }

    private static boolean isShareUuidToken(String raw) {
        if (raw == null || raw.length() != 36) return false;
        return raw.matches("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}");
    }

    private static String normalizeShareMime(String raw) {
        if (raw == null) return "";
        String base = raw;
        int semi = base.indexOf(';');
        if (semi >= 0) base = base.substring(0, semi);
        base = base.trim().toLowerCase(Locale.ROOT);
        return isValidMimeType(base) ? base : "";
    }

    private File ensureSharedInboxDir() {
        File dir = new File(getCacheDir(), "shared_inbox");
        if (!dir.exists()) {
            //noinspection ResultOfMethodCallIgnored
            dir.mkdirs();
        }
        return dir;
    }

    private void pruneStaleSharedInbox() {
        long now = SystemClock.elapsedRealtime();
        for (Map.Entry<String, StagedShareBlob> entry : shareBlobs.entrySet()) {
            StagedShareBlob blob = entry.getValue();
            if (blob == null || now - blob.createdAtMs > SHARE_TTL_MS || !blob.file.exists()) {
                shareBlobs.remove(entry.getKey());
                if (blob != null && blob.file.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    blob.file.delete();
                }
            }
        }
        long wallCutoff = System.currentTimeMillis() - SHARE_TTL_MS;
        File dir = new File(getCacheDir(), "shared_inbox");
        File[] files = dir.listFiles();
        if (files == null) return;
        for (File f : files) {
            if (f != null && f.isFile() && f.lastModified() < wallCutoff) {
                //noinspection ResultOfMethodCallIgnored
                f.delete();
            }
        }
    }

    private void discardShareFiles(PendingShare share) {
        for (StagedShareMeta meta : share.files) {
            StagedShareBlob removed = shareBlobs.remove(meta.token);
            if (removed != null) removed.file.delete();
        }
    }

    /** 统一处理 ACTION_SEND / ACTION_SEND_MULTIPLE：有文件/图片 URI 时走私有缓存流，纯文本沿用旧路。 */
    private void captureSharedContent(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        if (!Intent.ACTION_SEND.equals(action) && !Intent.ACTION_SEND_MULTIPLE.equals(action)) return;

        ArrayList<Uri> uris = new ArrayList<>();
        try {
            if (Intent.ACTION_SEND.equals(action)) {
                @SuppressWarnings("deprecation")
                Uri single = intent.getParcelableExtra(Intent.EXTRA_STREAM);
                if (single != null) uris.add(single);
            } else {
                @SuppressWarnings("deprecation")
                ArrayList<Uri> multi = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
                if (multi != null) {
                    for (Uri u : multi) {
                        if (u != null) uris.add(u);
                    }
                }
            }
            if (uris.isEmpty()) {
                ClipData clip = intent.getClipData();
                if (clip != null) {
                    for (int i = 0; i < clip.getItemCount(); i += 1) {
                        Uri u = clip.getItemAt(i).getUri();
                        if (u != null) uris.add(u);
                    }
                }
            }
        } catch (Throwable t) {
            Log.w(TAG, "failed to extract shared stream uris");
            return;
        }

        String mime = intent.getType();
        if (uris.isEmpty() && (!Intent.ACTION_SEND.equals(action) || !isPlainTextShare(mime))) return;
        PendingShare share;
        try {
            share = new PendingShare(
                    sanitizeShareText(intent.getCharSequenceExtra(Intent.EXTRA_TEXT), SHARE_TEXT_MAX),
                    sanitizeShareText(intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT), SHARE_TEXT_MAX));
        } catch (RuntimeException e) {
            Log.w(TAG, "failed to read share metadata");
            return;
        }
        if (uris.isEmpty() && share.text.isEmpty()) return;
        if (outstandingShares >= SHARE_MAX_PENDING) {
            Toast.makeText(this, "分享队列已满，请稍后重新分享", Toast.LENGTH_LONG).show();
            return;
        }
        outstandingShares += 1;
        String fallbackMime = normalizeShareMime(mime);
        shareWorker.execute(() -> {
            int limit = Math.min(uris.size(), SHARE_MAX_FILES);
            long remaining = SHARE_BATCH_MAX_BYTES;
            if (limit > 0) pruneStaleSharedInbox();
            for (int i = 0; i < limit && remaining > 0 && !Thread.currentThread().isInterrupted(); i += 1) {
                StagedShareMeta staged = stageSharedUri(uris.get(i), fallbackMime, i + 1, remaining);
                if (staged == null) continue;
                share.files.add(staged);
                remaining -= staged.size;
            }
            int skipped = uris.size() - share.files.size();
            runOnUiThread(() -> {
                if (isFinishing() || isDestroyed()) {
                    discardShareFiles(share);
                    return;
                }
                if (skipped > 0) {
                    Toast.makeText(this, "有 " + skipped + " 个分享文件超出上限或无法读取", Toast.LENGTH_LONG).show();
                }
                if (share.files.isEmpty() && share.text.isEmpty()) {
                    outstandingShares -= 1;
                    return;
                }
                pendingShares.addLast(share);
                deliverPendingShare();
            });
        });
    }

    private StagedShareMeta stageSharedUri(Uri uri, String fallbackMime, int index, long remaining) {
        if (uri == null || !isAllowedContentUri(uri.getScheme(), uri.getAuthority())) return null;
        if (SHARE_OWN_FILE_AUTHORITY.equalsIgnoreCase(uri.getAuthority())) return null;

        String name = null;
        long reportedSize = -1L;
        try (Cursor cursor = getContentResolver().query(
                uri, new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int nameCol = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (nameCol >= 0) name = cursor.getString(nameCol);
                int sizeCol = cursor.getColumnIndex(OpenableColumns.SIZE);
                if (sizeCol >= 0 && !cursor.isNull(sizeCol)) reportedSize = cursor.getLong(sizeCol);
            }
        } catch (Throwable ignored) {
        }

        String mime = "";
        try {
            mime = normalizeShareMime(getContentResolver().getType(uri));
        } catch (Throwable ignored) {
        }
        if (mime.isEmpty() || "*/*".equals(mime)) {
            mime = !fallbackMime.isEmpty() && !"*/*".equals(fallbackMime) ? fallbackMime : "application/octet-stream";
        }

        boolean isImage = mime.startsWith("image/");
        long maxBytes = Math.min(remaining, isImage ? SHARE_IMAGE_MAX_BYTES : SHARE_DOC_MAX_BYTES);
        if (reportedSize > maxBytes) {
            Log.w(TAG, "stageSharedUri skip: reported size exceeds limit (" + reportedSize + ")");
            return null;
        }

        String safeName = sanitizeDownloadFileName(name);
        if (safeName == null) {
            String ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mime);
            safeName = ext != null && !ext.isEmpty() ? ("shared-" + index + "." + ext) : ("shared-" + index);
        }

        String token = UUID.randomUUID().toString().toLowerCase(Locale.ROOT);
        File target = new File(ensureSharedInboxDir(), token + ".bin");
        long total = 0L;
        byte[] buf = new byte[16384];
        try (InputStream in = getContentResolver().openInputStream(uri)) {
            if (in == null) {
                Log.w(TAG, "stageSharedUri skip: openInputStream returned null");
                return null;
            }
            try (OutputStream out = Files.newOutputStream(target.toPath())) {
                int read;
                while ((read = in.read(buf)) != -1) {
                    if (Thread.currentThread().isInterrupted()) throw new IOException("share cancelled");
                    total += read;
                    if (total > maxBytes) {
                        out.close();
                        //noinspection ResultOfMethodCallIgnored
                        target.delete();
                        Log.w(TAG, "stageSharedUri skip: stream exceeded limit");
                        return null;
                    }
                    out.write(buf, 0, read);
                }
            }
        } catch (Throwable t) {
            //noinspection ResultOfMethodCallIgnored
            target.delete();
            Log.w(TAG, "stageSharedUri failed: " + t.getClass().getSimpleName());
            return null;
        }
        if (total <= 0L) {
            //noinspection ResultOfMethodCallIgnored
            target.delete();
            Log.w(TAG, "stageSharedUri skip: empty stream");
            return null;
        }

        shareBlobs.put(token, new StagedShareBlob(target, mime, SystemClock.elapsedRealtime()));
        return new StagedShareMeta(token, safeName, mime, total);
    }

    private void deliverPendingShare() {
        if (!bridgeAcked || bridgePort == null) return;
        shareInterceptOrigin = originOf(startUrl);
        while (!pendingShares.isEmpty()) {
            PendingShare share = pendingShares.peekFirst();
            try {
                JSONObject payload = new JSONObject();
                payload.put("v", BRIDGE_PROTOCOL_VERSION);
                payload.put("text", share.text);
                payload.put("title", share.title);
                if (share.files.isEmpty()) {
                    payload.put("action", "share");
                    payload.put("kind", "text");
                } else {
                    payload.put("action", "shareFiles");
                    JSONArray files = new JSONArray();
                    for (StagedShareMeta meta : share.files) {
                        JSONObject item = new JSONObject();
                        item.put("token", meta.token);
                        item.put("name", meta.name);
                        item.put("mime", meta.mime);
                        item.put("size", meta.size);
                        files.put(item);
                    }
                    payload.put("files", files);
                }
                String data = payload.toString();
                if (data.length() > SHARE_MESSAGE_MAX) {
                    payload.remove("title");
                    data = payload.toString();
                }
                boolean textOmitted = data.length() > SHARE_MESSAGE_MAX && !share.files.isEmpty();
                if (textOmitted) {
                    payload.remove("text");
                    data = payload.toString();
                }
                if (data.length() > SHARE_MESSAGE_MAX) {
                    discardShareFiles(share);
                    Toast.makeText(this, "分享内容过长，请分批重新分享", Toast.LENGTH_LONG).show();
                } else {
                    bridgePort.postMessage(new WebMessage(data));
                    if (textOmitted) Toast.makeText(this, "附带文字过长，已仅接收文件", Toast.LENGTH_LONG).show();
                }
            } catch (Exception e) {
                // 端口失效时保留当前批和后续批，等下一次握手。
                Log.w(TAG, "share delivery failed");
                return;
            }
            pendingShares.removeFirst();
            outstandingShares -= 1;
        }
    }

    private WebResourceResponse emptyShareError(int status, String reason) {
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        return new WebResourceResponse("text/plain", "utf-8", status, reason, headers,
                new ByteArrayInputStream(new byte[0]));
    }

    /**
     * 仅放行主文档同源 + 合法一次性 UUID 令牌的分享文件读取请求；读一次即销毁。
     * 注意：此回调在 WebView 后台线程触发，shareBlobs 与 shareInterceptOrigin 必须线程安全。
     */
    private WebResourceResponse interceptSharedBlobRequest(WebResourceRequest request) {
        if (request == null || request.getUrl() == null) return null;
        Uri uri = request.getUrl();
        String path = uri.getPath();
        if (path == null || !path.startsWith(SHARE_PATH_PREFIX)) return null;

        if (!"GET".equalsIgnoreCase(request.getMethod()) || request.isForMainFrame()) {
            return emptyShareError(403, "Forbidden");
        }
        String expectedOrigin = shareInterceptOrigin;
        if (expectedOrigin == null || !sameOrigin(uri.toString(), expectedOrigin)) {
            return emptyShareError(403, "Forbidden");
        }
        Map<String, String> reqHeaders = request.getRequestHeaders();
        String referer = reqHeaders == null ? null : reqHeaders.get("Referer");
        if (referer != null && !referer.isEmpty() && !sameOrigin(referer, expectedOrigin)) {
            return emptyShareError(403, "Forbidden");
        }

        String token = path.substring(SHARE_PATH_PREFIX.length());
        if (!isShareUuidToken(token)) {
            return emptyShareError(404, "Not Found");
        }
        StagedShareBlob blob = shareBlobs.remove(token);
        if (blob == null
                || SystemClock.elapsedRealtime() - blob.createdAtMs > SHARE_TTL_MS
                || !blob.file.exists()) {
            if (blob != null && blob.file.exists()) {
                //noinspection ResultOfMethodCallIgnored
                blob.file.delete();
            }
            return emptyShareError(404, "Not Found");
        }

        try {
            File file = blob.file;
            InputStream stream = new FilterInputStream(new FileInputStream(file)) {
                private boolean cleaned = false;

                @Override
                public void close() throws IOException {
                    try {
                        super.close();
                    } finally {
                        if (!cleaned) {
                            cleaned = true;
                            //noinspection ResultOfMethodCallIgnored
                            file.delete();
                        }
                    }
                }
            };
            Map<String, String> headers = new HashMap<>();
            headers.put("Cache-Control", "no-store");
            return new WebResourceResponse(blob.mime, null, 200, "OK", headers, stream);
        } catch (Throwable t) {
            //noinspection ResultOfMethodCallIgnored
            blob.file.delete();
            return emptyShareError(404, "Not Found");
        }
    }

    /** 分享类型只要 text/plain 本身（容忍 text/plain;charset=utf-8 这类带参数写法）。 */
    private static boolean isPlainTextShare(String type) {
        if (type == null) return false;
        String base = type;
        int semicolon = base.indexOf(';');
        if (semicolon >= 0) base = base.substring(0, semicolon);
        return "text/plain".equalsIgnoreCase(base.trim());
    }

    /**
     * 收下通知 extra 里的会话坐标，存成待投递内容。
     *
     * 冷启动（onCreate）和热启动（onNewIntent）都走这里：桥没就绪就只存着，
     * 等握手成功再投。两个 extra 都拿不到就什么都不做——不带坐标的通知还按
     * 老样子只把 App 拉起来，也不占着待投递位。
     */
    private void captureOpenSessionIntent(Intent intent) {
        if (intent == null) return;
        try {
            String session = normalizeTurnSession(intent.getStringExtra(EXTRA_OPEN_SESSION));
            String path = normalizeTurnSession(intent.getStringExtra(EXTRA_OPEN_PATH));
            if (session == null && path == null) return;
            pendingOpenSession = session == null ? "" : session;
            pendingOpenPath = path == null ? "" : path;
            // 只记长度：会话坐标不进 logcat
            Log.i(TAG, "open-session captured: session=" + pendingOpenSession.length()
                    + " path=" + pendingOpenPath.length());
        } catch (Throwable t) {
            Log.w(TAG, "failed to read open-session extra");
        }
    }

    /**
     * 把待投递的会话坐标投给页面。
     *
     * 与 deliverPendingShare 同一套门槛：端口在手 + 页面回过 hello。没就绪就原样留着，
     * 下次握手成功（或下一次 onNewIntent）再投；投递成功才清空，失败保留——
     * 宁可重投一次，也不让用户点开通知后停在首页。
     */
    private void deliverPendingOpenSession() {
        if ((pendingOpenSession == null || pendingOpenSession.isEmpty())
                && (pendingOpenPath == null || pendingOpenPath.isEmpty())) return;
        if (!bridgeAcked || bridgePort == null) return;
        try {
            JSONObject payload = new JSONObject();
            payload.put("v", BRIDGE_PROTOCOL_VERSION);
            payload.put("action", "openSession");
            payload.put("session", pendingOpenSession == null ? "" : pendingOpenSession);
            payload.put("path", pendingOpenPath == null ? "" : pendingOpenPath);
            bridgePort.postMessage(new WebMessage(payload.toString()));
            pendingOpenSession = "";
            pendingOpenPath = "";
            Log.i(TAG, "open-session delivered");
        } catch (Throwable t) {
            Log.w(TAG, "open-session delivery failed");
        }
    }

    /** 把真实系统栏 / 挖孔安全区（dp）投给页面，作为 WebView env() 恒 0 时的兜底。 */
    private void deliverSafeAreaInsets() {
        if (!hasSafeInsets || !bridgeAcked || bridgePort == null) return;
        try {
            JSONObject payload = new JSONObject();
            payload.put("v", BRIDGE_PROTOCOL_VERSION);
            payload.put("action", "insets");
            payload.put("top", safeInsetTopDp);
            payload.put("bottom", safeInsetBottomDp);
            bridgePort.postMessage(new WebMessage(payload.toString()));
        } catch (Throwable t) {
            Log.w(TAG, "insets delivery failed");
        }
    }

    static double clampSafeInsetDp(double dp) {
        if (!Double.isFinite(dp) || dp <= 0.0) return 0.0;
        double clamped = Math.min(dp, 120.0);
        return Math.round(clamped * 100.0) / 100.0;
    }

    private static final class InsetsReaderR {
        static int[] readSystemCutoutAndIme(WindowInsets insets) {
            Insets bar = insets.getInsets(WindowInsets.Type.statusBars() | WindowInsets.Type.displayCutout());
            Insets nav = insets.getInsets(WindowInsets.Type.navigationBars());
            Insets ime = insets.getInsets(WindowInsets.Type.ime());
            return new int[]{ bar.top, nav.bottom, ime.bottom };
        }

        static WindowInsets withoutIme(WindowInsets insets) {
            return new WindowInsets.Builder(insets)
                    .setInsets(WindowInsets.Type.ime(), Insets.NONE)
                    .setVisible(WindowInsets.Type.ime(), false)
                    .build();
        }
    }

    /**
     * 分享正文 / 标题的清洗与截断：统一换行、制表符当空格、去掉其余控制字符，再按字符数截断。
     *
     * 纯 Java（不碰 android.*），和 clampNotificationText 同一规格，可被裸 JVM 测试直接执行。
     * 与通知文案的区别是**保留换行**：分享过来的多半是正文，压成一行就读不懂了。
     * 截断不留半个 emoji：切在高位代理上就往前退一格，否则页面拿到的是一个坏字符。
     */
    static String sanitizeShareText(CharSequence raw, int max) {
        if (raw == null || max <= 0) return "";
        StringBuilder out = new StringBuilder(Math.min(raw.length(), max));
        for (int i = 0; i < raw.length() && out.length() < max; i += 1) {
            char c = raw.charAt(i);
            if (c == '\r') {
                if (i + 1 < raw.length() && raw.charAt(i + 1) == '\n') i += 1;   // \r\n 只当一个换行
                out.append('\n');
                continue;
            }
            if (c == '\t') {
                out.append(' ');
                continue;
            }
            if (Character.isISOControl(c)) continue;
            out.append(c);
        }
        if (out.length() == max && Character.isHighSurrogate(out.charAt(max - 1))) {
            out.setLength(max - 1);
        }
        return out.toString().trim();
    }

    /* ------------------------------------------------------------------ */
    /* JS → 原生通道（WebMessageChannel，只做通知 / 权限 / 屏幕常亮）          */
    /* ------------------------------------------------------------------ */

    /**
     * 页面（主 frame）加载完后，给网页递一个原生消息端口。
     *
     * 为何选 WebMessageChannel（而不是自定义 scheme）：
     *  - 壳里不能加 addJavascriptInterface（它对所有 frame 生效，卡片 iframe 也会拿到）；
     *  - 自定义 scheme 只能靠 URL 导航，shouldOverrideUrlLoading 只知道「目标是不是主 frame」
     *    而不知道是谁发起的：卡片 iframe 一句 top.location 就能冒充页面发通知；
     *  - createWebMessageChannel() + postWebMessage() 的投递对象是**主 frame**，而且只在
     *    文档 origin 与 targetOrigin 相符时才投——卡片拿不到端口，跨源页也收不到。
     *
     * 两个残余风险靠“少做事”封住：只认固定几个动作（notify / requestPermission / screen /
     * theme / getVersion / arm / disarm），报文有字符上限，版本不符 / 不是 JSON / 超长一律丢掉。
     */
    private void beginBridgeHandshake() {
        if (web == null || bridgeHandler == null) return;
        resetNativeBridge();
        final int round = bridgeRound;
        for (int i = 0; i < BRIDGE_RETRY_MS.length; i += 1) {
            if (i == 0) {
                postBridgePort(round);
                continue;
            }
            final long delay = BRIDGE_RETRY_MS[i];
            bridgeHandler.postDelayed(() -> {
                if (round != bridgeRound || bridgeAcked) return;   // 页面换了 / 已经握手成功
                postBridgePort(round);
            }, delay);
        }
    }

    /** 投一轮端口。实发失败（旧 WebView 提供者没实现通道）就认定没有原生桥，不再重试。 */
    private void postBridgePort(int round) {
        if (round != bridgeRound || web == null || startUrl == null) return;
        if (errorPageShown) return;                             // 错误页里没有我们的脚本
        if (!sameOrigin(web.getUrl(), startUrl)) return;        // 只给同源文档递端口
        String origin = originOf(startUrl);
        if (origin == null) return;
        try {
            WebMessagePort[] channel = web.createWebMessageChannel();
            if (channel == null || channel.length < 2
                    || channel[0] == null || channel[1] == null) return;
            WebMessagePort nativePort = channel[0];
            WebMessagePort pagePort = channel[1];
            closeBridgePort();                                  // 关掉上一轮的端口（页面会改用新的那条）
            bridgePort = nativePort;
            nativePort.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
                @Override
                public void onMessage(WebMessagePort port, WebMessage message) {
                    handleBridgeMessage(port, message == null ? null : message.getData());
                }
            });
            // 端口随 WebMessage 一起投出去：投递对象是主 frame，且只投给 origin 相符的文档。
            web.postWebMessage(new WebMessage(BRIDGE_HELLO, new WebMessagePort[]{pagePort}), Uri.parse(origin));
        } catch (Throwable t) {
            // 极少数 WebView 提供者没实现 WebMessage 通道：当作没有原生桥，页面安静降级
            Log.w(TAG, "native bridge unavailable", t);
            closeBridgePort();
            bridgeRound += 1;                                   // 本轮剩下的重投全部作废
        }
    }

    /**
     * 端口上来的每一条消息。
     *
     * 认的动作只有这几种：notify / requestPermission / requestMicPermission / screen / theme /
     * getVersion / saveImage / arm / disarm / voiceCallStart / voiceCallStop / voiceCallRoute。
     * 另外认一个无副作用的 hello（握手回执），它不是一个动作。
     * 这不是通用 RPC，别往里加东西；具体做什么全在各个私有方法里（包括存图的
     * handleSaveImage 与回合状态兜底的 armTurnWatch / disarmTurnWatch），这里只当路由器。
     *
     * 长度校验分两道：默认口径 2048 字符，只有 saveImage 能用到 BRIDGE_SAVE_IMAGE_MAX_CHARS
     * （图片只能以 base64 进来）。大报文先按前缀认一下动作，避免为了看一眼 action
     * 就把十几 MB 的 JSON 解析一遍。
     */
    private void handleBridgeMessage(WebMessagePort port, String data) {
        if (port == null || data == null) return;
        if (data.length() > BRIDGE_MAX_CHARS) {
            String peek = data.substring(0, Math.min(data.length(), BRIDGE_ACTION_PEEK_CHARS));
            boolean maybeSaveImage = data.length() <= BRIDGE_SAVE_IMAGE_MAX_CHARS
                    && peek.contains("\"saveImage\"");
            boolean maybeShareText = data.length() <= BRIDGE_SHARE_TEXT_MAX_CHARS
                    && peek.contains("\"shareText\"");
            boolean maybeSaveTextFile = data.length() <= BRIDGE_SAVE_TEXT_MAX_CHARS
                    && peek.contains("\"saveTextFile\"");
            if (!maybeSaveImage && !maybeShareText && !maybeSaveTextFile) {
                // 只记长度，不把内容写进 logcat
                Log.w(TAG, "bridge message dropped: too long (" + data.length() + ")");
                return;
            }
        }
        JSONObject msg;
        try {
            msg = new JSONObject(data);
        } catch (Exception e) {
            Log.w(TAG, "bridge message dropped: not json");
            return;
        }
        if (msg.optInt("v", 0) != BRIDGE_PROTOCOL_VERSION) {
            Log.w(TAG, "bridge message dropped: bad version");
            return;
        }
        if (msg.optBoolean("hello", false)) {
            if (port == bridgePort) {
                bridgeAcked = true;
                // 握手刚成功：把攒着的分享 / 会话坐标 / 真实安全区投出去
                deliverPendingShare();
                deliverPendingOpenSession();
                deliverSafeAreaInsets();
            }
            Log.i(TAG, "native bridge ready");
            return;
        }
        String action = msg.optString("action", "");
        if ("arm".equals(action)) {
            armTurnWatch(msg);
            return;
        }
        if ("disarm".equals(action)) {
            disarmTurnWatch("page asked");
            return;
        }
        if ("notify".equals(action)) {
            // 页面主动发的通知报文里没有会话坐标：保持只把 App 拉起来的老行为。
            showTurnNotification(msg.optString("title", ""), msg.optString("body", ""), "", "");
            return;
        }
        if ("requestPermission".equals(action)) {
            handlePermissionRequest(port, msg.optString("id", ""));
            return;
        }
        if ("requestMicPermission".equals(action)) {
            handleMicPermissionRequest(port, msg.optString("id", ""));
            return;
        }
        if ("voiceCallStart".equals(action)) {
            handleVoiceCallStart(msg);
            return;
        }
        if ("voiceCallStop".equals(action)) {
            handleVoiceCallStop();
            return;
        }
        if ("voiceCallRoute".equals(action)) {
            handleVoiceCallRoute(msg);
            return;
        }
        if ("screen".equals(action)) {
            handleScreenFlag(msg);
            return;
        }
        if ("theme".equals(action)) {
            handleTheme(msg);
            return;
        }
        if ("getVersion".equals(action)) {
            replyVersion(port);
            return;
        }
        if ("saveImage".equals(action)) {
            handleSaveImage(port, msg);
            return;
        }
        if ("saveTextFile".equals(action)) {
            handleSaveTextFile(port, msg);
            return;
        }
        if ("shareText".equals(action)) {
            handleShareText(msg);
            return;
        }
        if ("haptic".equals(action)) {
            handleHaptic(msg);
            return;
        }
        Log.w(TAG, "bridge message dropped: unsupported action");
    }

    /**
     * 页面报告当前深浅。壳做两件事：WebView 底色兜底、系统栏图标的明暗。
     *
     * 现在是 edge-to-edge（见 onCreate）：网页铺满全屏，系统栏区域由网页自己画，
     * 外壳不再需要替它补那一条底色。这里保留颜色是因为两点：冷启动那一刻网页
     * 还没画出来时的兜底，以及 Android 14 及以下对 setXxxBarColor 的兼容
     * （targetSdk 36 起 15+ 强制 edge-to-edge，颜色会被系统忽略）。
     * 真正决定观感的仍是图标明暗：浅背景配深图标，深背景配白图标。
     */
    private void handleTheme(JSONObject msg) {
        Object raw = msg.opt("dark");
        if (!(raw instanceof Boolean)) {
            Log.w(TAG, "theme action dropped: bad flag");
            return;
        }
        final boolean dark = (Boolean) raw;
        // 回调可能在非 UI 线程上：窗口相关的都只许在主线程改
        runOnUiThread(() -> applyThemeColors(dark));
    }

    /**
     * 回一个版本号给页面（C2 诊断面板用）。
     *
     * 只回 versionName / versionCode：诊断要回答的是「你装的是哪个包」，
     * 不需要包名、签名或安装来源。取不到就不回（页面超时后显示「未知」），
     * 不要拿一个编造的值充数。
     */
    private void replyVersion(WebMessagePort port) {
        if (port == null) return;
        try {
            PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0);
            JSONObject payload = new JSONObject();
            payload.put("v", BRIDGE_PROTOCOL_VERSION);
            payload.put("action", "version");
            payload.put("name", info.versionName == null ? "" : info.versionName);
            payload.put("code", Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                    ? info.getLongVersionCode()
                    : info.versionCode);
            port.postMessage(new WebMessage(payload.toString()));
        } catch (Throwable t) {
            Log.w(TAG, "version reply failed: " + t.getMessage());
        }
    }

    /* ------------------------------------------------------------------ */
    /* 图片存进系统相册（页面侧在 web/image-save.js）                         */
    /* ------------------------------------------------------------------ */

    /** 存图失败的原因码。只有这几种，页面按码翻成一句人话（不支持/太大/权限…）。 */
    private static final class SaveImageException extends Exception {
        private static final long serialVersionUID = 1L;
        final String reason;

        SaveImageException(String reason) {
            super(reason);
            this.reason = reason;
        }
    }

    /**
     * 页面把一张图存进系统相册。
     *
     * 为何让页面先转成 base64 dataURL：壳没有任何去拿页面内存里那张图的通道——
     * 不能 addJavascriptInterface，也没有本地 http 端点；递 URL 更不可靠（/gw/file/ 要登录态，
     * 跨源图在 WebView 里同样受 CORS 限制）。页面已经把那图渲出来过，转 base64 是唯一
     * 一定能拿到像素的路。代价是报文很大，所以 saveImage 有自己的一份长度预算。
     *
     * 输入只收 data:image/...;base64,...：mime 白名单、字节上限、文件名清洗全在
     * writeImageToMediaStore 里。整条链走后台线程（几 MB 解码 + 写盘不能压主线程），
     * 结果用同一个 id 回执；页面超时就当没存上。
     *
     * 为什么只支持 Android 10 及以上：存相册只有分区存储这条路（insert + IS_PENDING），
     * 它不需要任何存储权限；而 pre-Q 必须拿到 WRITE_EXTERNAL_STORAGE 才能写外部媒体库，
     * 那个权限我们已经明确不申请。目标设备是 Android 13，旧分支在本机也无从验证，
     * 留一条不可测的路只会让回执多一种没人看过的失败。所以旧系统直接回一句人话。
     */
    private void handleSaveImage(WebMessagePort port, JSONObject msg) {
        final WebMessagePort replyPort = port;
        final String id = msg.optString("id", "");
        final String dataUrl = msg.optString("dataUrl", "");
        final String filename = msg.optString("filename", "");
        if (dataUrl.isEmpty()) {
            replySaveImage(replyPort, id, false, null, "empty");
            return;
        }
        // 旧系统：不折腾权限、也不去碰 insertImage（它需要的写权限我们就是不给）。
        // 先判再解码：这条分支上没必要为一张存不进去的图解几 MB 的 base64。
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            replySaveImage(replyPort, id, false, null, "需要 Android 10 及以上");
            return;
        }
        Thread worker = new Thread(() -> {
            try {
                String uri = writeImageToMediaStore(dataUrl, filename);
                replySaveImage(replyPort, id, true, uri, null);
            } catch (SaveImageException e) {
                Log.w(TAG, "saveImage failed: " + e.reason);
                replySaveImage(replyPort, id, false, null, e.reason);
            } catch (Throwable t) {
                // 只记异常类型：消息里可能带 ROM 的私路径
                Log.w(TAG, "saveImage failed: " + t.getClass().getSimpleName());
                replySaveImage(replyPort, id, false, null, "io");
            }
        }, "hana-save-image");
        // 守护线程：用户在存图中途杀掉 App，不应该因为一个写盘任务把进程拖住
        worker.setDaemon(true);
        worker.start();
    }

    /**
     * dataURL → 字节 → 相册。返回 MediaStore 里的 uri 字符串。
     *
     * 走分区存储：insert 时先 IS_PENDING=1，写完再改回 0。
     * 为什么必须这么写：不置 PENDING 的话，相册/第三方看图应用可能在字节只写了一半时就
     * 扫到这张图，用户看到的就是一张半截或者全黑的图；IS_PENDING 还省掉了任何存储权限
     * （调用方已保证低版本不会走到这里，见 handleSaveImage）。
     *
     * 相对路径统一落到 Pictures/Hana：用户翻相册时能一眼找到，也不会跟截图混在一起。
     */
    private String writeImageToMediaStore(String dataUrl, String filename) throws SaveImageException {
        String mime = imageMimeOf(dataUrl);
        String payload = dataUrl.substring(dataUrl.indexOf(',') + 1);
        // 先看 base64 长度：解码要按这个尺寸分配内存，超限的不应该进到解码那一步
        if (payload.length() > ((SAVE_IMAGE_MAX_BYTES + 2) / 3) * 4 + 8) {
            throw new SaveImageException("too-large");
        }
        byte[] bytes;
        try {
            bytes = Base64.decode(payload, Base64.DEFAULT);
        } catch (IllegalArgumentException e) {
            throw new SaveImageException("decode");
        }
        if (bytes == null || bytes.length == 0) throw new SaveImageException("empty");
        if (bytes.length > SAVE_IMAGE_MAX_BYTES) throw new SaveImageException("too-large");

        String name = safeImageName(filename, mime);

        ContentValues values = new ContentValues();
        values.put(MediaStore.Images.Media.DISPLAY_NAME, name);
        values.put(MediaStore.Images.Media.MIME_TYPE, mime);
        values.put(MediaStore.Images.Media.RELATIVE_PATH,
                Environment.DIRECTORY_PICTURES + "/" + SAVE_IMAGE_ALBUM);
        values.put(MediaStore.Images.Media.IS_PENDING, 1);

        Uri target;
        try {
            target = getContentResolver().insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values);
        } catch (Throwable t) {
            // 存储满、MediaProvider 被禁用之类：同样只是一次存图失败
            throw new SaveImageException("io");
        }
        if (target == null) throw new SaveImageException("io");

        try (OutputStream out = getContentResolver().openOutputStream(target, "w")) {
            if (out == null) throw new SaveImageException("io");
            out.write(bytes);
            out.flush();
        } catch (IOException e) {
            // 半截的条目留在相册里只会是一张打不开的图：先删掉再报错
            deleteQuietly(target);
            throw new SaveImageException("io");
        } catch (SaveImageException e) {
            deleteQuietly(target);
            throw e;
        }

        ContentValues done = new ContentValues();
        done.put(MediaStore.Images.Media.IS_PENDING, 0);
        int published;
        try {
            published = getContentResolver().update(target, done, null, null);
        } catch (Throwable t) {
            Log.w(TAG, "saveImage: clear IS_PENDING failed", t);
            published = 0;
        }
        if (published <= 0) {
            // IS_PENDING 没清掉 = 这张图对用户不可见（相册会把它当成写了一半的条目，
            // 不是「晚一点出现」）。既然没真的发布，就不能回成功：删掉半成品再报失败，
            // 否则页面会告诉用户「已保存」，而相册里根本找不到。
            deleteQuietly(target);
            throw new SaveImageException("publish");
        }
        return target.toString();
    }

    /** 删掉一条没写完的 MediaStore 记录；失败就算了（反正接下来就要报错）。 */
    private void deleteQuietly(Uri target) {
        try {
            getContentResolver().delete(target, null, null);
        } catch (Throwable ignored) {
            // 清理失败不影响本次回执
        }
    }

    /**
     * 从 dataURL 里取 mime 并比对白名单。
     *
     * 只认这四种：它们的文件头跟扩展名一一对应，相册能直接预览。
     * 其余（svg、bmp、未知声明）一律拒绝——存进相册也打不开，不如不给用户一个坏文件。
     */
    private String imageMimeOf(String dataUrl) throws SaveImageException {
        if (dataUrl == null || !dataUrl.startsWith("data:")) throw new SaveImageException("mime");
        int comma = dataUrl.indexOf(',');
        if (comma < 0) throw new SaveImageException("mime");
        String header = dataUrl.substring("data:".length(), comma);
        int semi = header.indexOf(';');
        if (semi < 0 || !header.substring(semi + 1).toLowerCase(Locale.US).startsWith("base64")) {
            throw new SaveImageException("mime");
        }
        String mime = header.substring(0, semi).toLowerCase(Locale.US).trim();
        if (!"image/png".equals(mime) && !"image/jpeg".equals(mime)
                && !"image/gif".equals(mime) && !"image/webp".equals(mime)) {
            throw new SaveImageException("mime");
        }
        return mime;
    }

    /** mime → 扩展名。相册按扩展名决定用什么打开，写错就打不开。 */
    private static String imageExtension(String mime) {
        if ("image/png".equals(mime)) return "png";
        if ("image/gif".equals(mime)) return "gif";
        if ("image/webp".equals(mime)) return "webp";
        return "jpg";
    }

    /**
     * 文件名清洗：相册里的名字最终来自页面，不能当一个路径用。
     *
     * 去路径分隔符（`../x.png` 在某些 ROM 上会拼出目录外的路径）、去控制字符与
     * MediaStore 的非法字符（`<>:"|?*`）、去前导点（会变成隐藏文件，用户以为没存上）、
     * 截长，最后按真实 mime 补扩展名（页面递来的名字可能自己带一个错的）。
     */
    private static String safeImageName(String raw, String mime) {
        String text = raw == null ? "" : raw.trim();
        int slash = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\'));
        if (slash >= 0) text = text.substring(slash + 1);
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < text.length() && out.length() < SAVE_IMAGE_NAME_MAX; i += 1) {
            char c = text.charAt(i);
            if (c < 0x20 || c == 0x7f) continue;
            if ("<>:\"|?*".indexOf(c) >= 0) continue;
            out.append(c);
        }
        String base = out.toString()
                .replaceAll("(?i)\\.(png|jpe?g|gif|webp)$", "")
                .replaceAll("^[.\\s]+", "")
                .trim();
        if (base.isEmpty()) base = "hana-image";
        return base + "." + imageExtension(mime);
    }

    /**
     * 存图回执。字段与页面侧 acceptSaveReply 一字不差：{v, reply:'saveImage', id, ok, uri|error}。
     * 回主线程发：端口回调与写盘线程不同，统一在一个线程上发不会搞出两个线程同时写同一条端口。
     */
    private void replySaveImage(WebMessagePort port, String id, boolean ok, String uri, String error) {
        sendSaveReply(port, "saveImage", id, ok, uri, error);
    }

    private void sendSaveReply(WebMessagePort port, String replyType, String id, boolean ok, String uri, String error) {
        if (port == null) return;
        JSONObject payload = new JSONObject();
        try {
            payload.put("v", BRIDGE_PROTOCOL_VERSION);
            payload.put("reply", replyType);
            payload.put("id", id == null ? "" : id);
            payload.put("ok", ok);
            if (ok) {
                payload.put("uri", uri == null ? "" : uri);
            } else {
                payload.put("error", error == null || error.isEmpty() ? "failed" : error);
            }
        } catch (Exception e) {
            Log.w(TAG, replyType + " reply build failed");
            return;
        }
        final String text = payload.toString();
        runOnUiThread(() -> {
            try {
                port.postMessage(new WebMessage(text));
            } catch (Throwable t) {
                // 端口死了（页面导航）：页面那边自己超时收尾
                Log.w(TAG, replyType + " reply failed");
            }
        });
    }

    /**
     * 轻触觉反馈：仅映射三档系统标准手势震动，尊重用户系统「触感反馈」设置且无需 VIBRATE 权限。
     */
    private void handleHaptic(JSONObject msg) {
        String kind = msg.optString("kind", "tap");
        final int code;
        if ("longPress".equals(kind)) {
            code = HapticFeedbackConstants.LONG_PRESS;
        } else if ("success".equals(kind) && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            code = HapticFeedbackConstants.CONFIRM;
        } else {
            code = HapticFeedbackConstants.KEYBOARD_TAP;
        }
        runOnUiThread(() -> {
            if (web != null) {
                web.performHapticFeedback(code);
            }
        });
    }

    /**
     * 页面发起原生系统分享（单条回复转发到微信 / 备忘录等）。
     */
    private void handleShareText(JSONObject msg) {
        String rawText = msg.optString("text", "");
        String cleanText = rawText.replaceAll("[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F]", "").trim();
        if (cleanText.isEmpty()) return;
        if (cleanText.length() > SHARE_TEXT_MAX) {
            cleanText = cleanText.substring(0, SHARE_TEXT_MAX);
        }
        String rawTitle = msg.optString("title", "");
        String cleanTitle = rawTitle.replaceAll("[\\r\\n\\t\\u0000-\\u001F\\u007F]", " ").trim();
        if (cleanTitle.length() > 120) cleanTitle = cleanTitle.substring(0, 120);

        final String finalText = cleanText;
        final String finalTitle = cleanTitle;
        runOnUiThread(() -> {
            try {
                Intent send = new Intent(Intent.ACTION_SEND);
                send.setType("text/plain");
                send.putExtra(Intent.EXTRA_TEXT, finalText);
                if (!finalTitle.isEmpty()) send.putExtra(Intent.EXTRA_SUBJECT, finalTitle);
                startActivity(Intent.createChooser(send, "分享内容"));
            } catch (Throwable t) {
                Log.w(TAG, "shareText failed: " + t.getClass().getSimpleName());
                Toast.makeText(MainActivity.this, "当前没有可分享的应用", Toast.LENGTH_SHORT).show();
            }
        });
    }

    /**
     * 把 Markdown / 文本存到系统「下载/Hana」目录（Android 10+ 分区存储，无需存储权限）。
     */
    private void handleSaveTextFile(WebMessagePort port, JSONObject msg) {
        final WebMessagePort replyPort = port;
        final String id = msg.optString("id", "");
        final String content = msg.optString("content", "");
        final String filename = msg.optString("filename", "");
        if (content.trim().isEmpty()) {
            sendSaveReply(replyPort, "saveTextFile", id, false, null, "empty");
            return;
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            sendSaveReply(replyPort, "saveTextFile", id, false, null, "需要 Android 10 及以上");
            return;
        }
        Thread worker = new Thread(() -> {
            try {
                String uri = writeTextToDownloads(content, filename);
                sendSaveReply(replyPort, "saveTextFile", id, true, uri, null);
            } catch (SaveImageException e) {
                Log.w(TAG, "saveTextFile failed: " + e.reason);
                sendSaveReply(replyPort, "saveTextFile", id, false, null, e.reason);
            } catch (Throwable t) {
                Log.w(TAG, "saveTextFile failed: " + t.getClass().getSimpleName());
                sendSaveReply(replyPort, "saveTextFile", id, false, null, "io");
            }
        }, "hana-save-text");
        worker.setDaemon(true);
        worker.start();
    }

    private String writeTextToDownloads(String content, String filename) throws SaveImageException {
        byte[] bytes = content.getBytes(StandardCharsets.UTF_8);
        if (bytes.length == 0) throw new SaveImageException("empty");
        if (bytes.length > SAVE_TEXT_MAX_BYTES) throw new SaveImageException("too-large");

        String name = safeMarkdownName(filename);
        ContentValues values = new ContentValues();
        values.put(MediaStore.Downloads.DISPLAY_NAME, name);
        values.put(MediaStore.Downloads.MIME_TYPE, "text/markdown");
        values.put(MediaStore.Downloads.RELATIVE_PATH,
                Environment.DIRECTORY_DOWNLOADS + "/" + SAVE_IMAGE_ALBUM);
        values.put(MediaStore.Downloads.IS_PENDING, 1);

        Uri target;
        try {
            target = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
        } catch (Throwable t) {
            throw new SaveImageException("io");
        }
        if (target == null) throw new SaveImageException("io");

        try (OutputStream out = getContentResolver().openOutputStream(target, "w")) {
            if (out == null) throw new SaveImageException("io");
            out.write(bytes);
            out.flush();
        } catch (IOException e) {
            deleteQuietly(target);
            throw new SaveImageException("io");
        } catch (SaveImageException e) {
            deleteQuietly(target);
            throw e;
        }

        ContentValues done = new ContentValues();
        done.put(MediaStore.Downloads.IS_PENDING, 0);
        int published;
        try {
            published = getContentResolver().update(target, done, null, null);
        } catch (Throwable t) {
            Log.w(TAG, "saveTextFile: clear IS_PENDING failed", t);
            published = 0;
        }
        if (published <= 0) {
            // 同上：pending 里的文件在下载目录里是不可见的，回成功等于骗用户。
            deleteQuietly(target);
            throw new SaveImageException("publish");
        }
        return name;
    }

    private static String safeMarkdownName(String raw) {
        String text = raw == null ? "" : raw.trim();
        int slash = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\'));
        if (slash >= 0) text = text.substring(slash + 1);
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < text.length() && out.length() < SAVE_IMAGE_NAME_MAX; i += 1) {
            char c = text.charAt(i);
            if (c < 0x20 || c == 0x7f) continue;
            if ("<>:\"|?*".indexOf(c) >= 0) continue;
            out.append(c);
        }
        String base = out.toString()
                .replaceAll("(?i)\\.(md|markdown|txt)$", "")
                .replaceAll("^[.\\s]+", "")
                .trim();
        if (base.isEmpty()) base = "hana-note";
        return base + ".md";
    }

    /**
     * 把主题落到窗口上。
     *
     * 底色只在两种边缘情况下看得见：冷启动网页尚未绘制，以及低版本系统栏颜色。
     * 常态下网页自身的背景铺满全屏，包括系统栏区域。
     */
    private void applyThemeColors(boolean dark) {
        pageThemeDark = dark;
        final int bg = dark ? THEME_DARK_BG : THEME_LIGHT_BG;
        if (web != null) web.setBackgroundColor(bg);
        View contentView = findViewById(android.R.id.content);
        if (contentView != null) contentView.setBackgroundColor(bg);
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            try {
                getWindow().setStatusBarColor(bg);
                getWindow().setNavigationBarColor(bg);
            } catch (Exception e) {
                // 部分 ROM 会在这里抛：颜色不再是必需的，图标明暗才是
                Log.w(TAG, "system bar color ignored: " + e.getMessage());
            }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            WindowInsetsController controller = getWindow().getInsetsController();
            if (controller != null) {
                final int mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                        | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                // 传 0 是「浅色图标」，传 mask 是「深色图标」：深色主题下必须把深图标清掉
                controller.setSystemBarsAppearance(dark ? 0 : mask, mask);
            }
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            View decor = getWindow().getDecorView();
            int flags = decor.getSystemUiVisibility();
            final int light = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
            flags = dark ? (flags & ~light) : (flags | light);
            decor.setSystemUiVisibility(flags);
        }
    }

    /**
     * 页面要「保持屏幕常亮」。只收真正的布尔值：'true' / 1 / 缺失一律忽略（没回执）。
     *
     * 这条不需要回执：页面只想知道开关有没有生效，壳这边没有可拒绝的业务理由
     * （拿不到窗口标志也顶多是不生效）。
     */
    private void handleScreenFlag(JSONObject msg) {
        Object raw = msg.opt("on");
        if (!(raw instanceof Boolean)) {
            Log.w(TAG, "screen action dropped: bad flag");
            return;
        }
        final boolean on = (Boolean) raw;
        // 回调可能在非 UI 线程上：窗口标志只许在主线程改
        runOnUiThread(() -> {
            screenKeptOnByPage = on;
            syncKeepScreenOn();
        });
    }

    /**
     * 加 / 清 FLAG_KEEP_SCREEN_ON。
     *
     * 用窗口标志而不是 WakeLock：它随窗口生命周期走（页面看不见时系统自己就不再生效），
     * 而且不需要 WAKE_LOCK 权限。onPause 里还会再无条件清一次。
     *
     * 只给 syncKeepScreenOn() 调：谁要常亮是两件事（页面生成中 / 通话中），
     * 两处各自 addFlags/clearFlags 的话，一边结束就会把另一边的也清掉。
     */
    private void applyKeepScreenOn(boolean on) {
        try {
            if (on) {
                getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            } else {
                getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            }
        } catch (Throwable t) {
            // 窗口已经没了（正在销毁）：没什么可做的，也不能因此崩掉壳
            Log.w(TAG, "keep screen on unavailable");
        }
    }

    /**
     * 按「现在还有谁要常亮」重算窗口标志。
     *
     * 以前两处各自 addFlags / clearFlags：生成结束时页面发一条 false 就把通话中的常亮
     * 一起清了（反过来通话结束会把生成中的清掉），用户看到的是「明明还在跑却熄屏」。
     * 这里只算一个和：有一边还要就亮着，两边都撤才灭。
     */
    private void syncKeepScreenOn() {
        applyKeepScreenOn(screenKeptOnByPage || voiceCallKeptScreenOn);
    }

    /**
     * 页面要通知权限。
     *
     * API 33+ 才有 POST_NOTIFICATIONS 这个运行时权限（minSdk 26 的老系统直接按系统通知
     * 开关回答）。结果是异步的：先记下端口和请求 id，onRequestPermissionsResult 里再回给页面。
     */
    private void handlePermissionRequest(WebMessagePort port, String requestId) {
        String known = currentNotificationPermission();
        if (known != null) {
            replyPermission(port, requestId, known);
            return;
        }
        // 已经问过一次还是没给：不再弹第二次（用户很可能就是不想给）。
        // 后来在系统设置里批准了的话，currentNotificationPermission() 会直接回 granted。
        if (prefs != null && prefs.getBoolean(KEY_NOTIF_PERM_ASKED, false)) {
            replyPermission(port, requestId, PERM_DENIED);
            return;
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            replyPermission(port, requestId, PERM_UNSUPPORTED);
            return;
        }
        permissionPort = port;
        permissionRequestId = requestId;
        if (prefs != null) prefs.edit().putBoolean(KEY_NOTIF_PERM_ASKED, true).apply();
        try {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_POST_NOTIFICATIONS);
        } catch (Throwable t) {
            Log.w(TAG, "requestPermissions failed", t);
            permissionPort = null;
            permissionRequestId = null;
            replyPermission(port, requestId, PERM_UNSUPPORTED);
        }
    }

    /**
     * 当前通知权限的结论：granted / denied；null 表示「还没问过，可以问」。
     *
     * API 33 之前没有这个运行时权限，只看系统里的通知总开关——关掉就是 denied，
     * 我们没法替用户打开，也不该反复请求。
     */
    private String currentNotificationPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm == null) return PERM_UNSUPPORTED;
            return nm.areNotificationsEnabled() ? PERM_GRANTED : PERM_DENIED;
        }
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) {
            return PERM_GRANTED;
        }
        return null;
    }

    /** 把权限结论回给页面；端口可能已经失效，失败只记一行。 */
    private void replyPermission(WebMessagePort port, String requestId, String status) {
        if (port == null) return;
        try {
            JSONObject reply = new JSONObject();
            reply.put("v", BRIDGE_PROTOCOL_VERSION);
            reply.put("reply", "permission");
            reply.put("id", requestId == null ? "" : requestId);
            reply.put("status", status);
            port.postMessage(new WebMessage(reply.toString()));
        } catch (Throwable ignored) {
            Log.w(TAG, "permission reply failed");
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_RECORD_AUDIO) {
            // 麦克风：两条等待路径（WebView 请求 / 原生桥请求）在这里一起收尾
            handleRecordAudioResult(grantResults);
            return;
        }
        if (requestCode != REQ_POST_NOTIFICATIONS) return;
        boolean granted = grantResults != null && grantResults.length > 0
                && grantResults[0] == PackageManager.PERMISSION_GRANTED;
        WebMessagePort port = permissionPort;
        String requestId = permissionRequestId;
        permissionPort = null;
        permissionRequestId = null;
        Log.i(TAG, "notification permission " + (granted ? PERM_GRANTED : PERM_DENIED));
        replyPermission(port, requestId, granted ? PERM_GRANTED : PERM_DENIED);
    }

    /* ------------------------------------------------------------------ */
    /* 语音通话：麦克风权限、前台保活与路由                                   */
    /* ------------------------------------------------------------------ */

    /**
     * WebView 的权限请求（页面里的 getUsermedia）。四道检查全过才可能放行，否则一律 deny：
     *
     *  1. 有请求、不在错误页、WebView 还在；
     *  2. 顶层页面与配置地址严格同源（壳被导到别的页面后不能仍然开麦）；
     *  3. **发起帧**也与配置地址严格同源（request.getOrigin()）——卡片 iframe 都是跨源
     *     sandbox 文档，这一条把它们彻底挡在外面；
     *  4. 资源只允许 RESOURCE_AUDIO_CAPTURE：视频 / 相机 / DRM 一律拒，即使同源页面要。
     */
    private void handleWebPermissionRequest(PermissionRequest request) {
        if (!isTrustedAudioCaptureRequest(request)) {
            denyWebPermission(request);
            return;
        }
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            grantWebPermission(request);
            return;
        }
        // 未授权：旧的待决请求先拒掉（单飞），这一次的先暂存，等系统回调再复核来源
        denyPendingWebPermission();
        pendingWebPermissionRequest = request;
        try {
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_RECORD_AUDIO);
        } catch (Throwable t) {
            Log.w(TAG, "record audio permission request failed", t);
            pendingWebPermissionRequest = null;
            denyWebPermission(request);
        }
    }

    private boolean isTrustedAudioCaptureRequest(PermissionRequest request) {
        WebView current = web;
        if (request == null || errorPageShown || current == null) return false;
        if (!sameOrigin(current.getUrl(), startUrl)) return false;
        Uri origin = request.getOrigin();
        if (origin == null || !sameOrigin(origin.toString(), startUrl)) return false;
        String[] resources = request.getResources();
        if (resources == null || resources.length == 0) return false;
        for (String resource : resources) {
            if (!PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource)) return false;
        }
        return true;
    }

    /** 只授录音这一项：即使页面一次要了多个资源，也不把别的能力带进去。 */
    private void grantWebPermission(PermissionRequest request) {
        if (request == null) return;
        runOnUiThread(() -> {
            try {
                request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
            } catch (Throwable t) {
                Log.w(TAG, "web permission grant failed", t);
            }
        });
    }

    private void denyWebPermission(PermissionRequest request) {
        if (request == null) return;
        runOnUiThread(() -> {
            try {
                request.deny();
            } catch (Throwable ignored) {
                // 请求已经失效（页面导航走 / Activity 正在销毁）：没什么可拒的
            }
        });
    }

    /** 拒掉并置空暂存的 WebView 权限请求。Activity 销毁时必须走一次，否则页面永远等不到结论。 */
    private void denyPendingWebPermission() {
        PermissionRequest pending = pendingWebPermissionRequest;
        pendingWebPermissionRequest = null;
        denyWebPermission(pending);
    }

    /**
     * 页面要麦克风权限（原生桥 requestMicPermission）。
     *
     * 与通知权限完全分开的两组字段：两条权限的结论绝不能串用。已经授权就直接回 granted
     * （用户在系统设置里授权过也算）；还没授权就弹框，并把端口与请求 id 挂上，
     * onRequestPermissionsResult 里再回给页面。
     */
    private void handleMicPermissionRequest(WebMessagePort port, String requestId) {
        if (port == null) return;
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            replyMicPermission(port, requestId, PERM_GRANTED);
            return;
        }
        // 已经有系统权限框在等结果（WebView 那条，或另一条桥请求）：只挂上，不再弹第二个框，
        // 同一个结果会一并回给两条路径。
        final boolean dialogInFlight = micPermissionRequestId != null || pendingWebPermissionRequest != null;
        micPermissionPort = port;
        micPermissionRequestId = requestId;
        if (dialogInFlight) return;
        try {
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_RECORD_AUDIO);
        } catch (Throwable t) {
            Log.w(TAG, "record audio permission request failed", t);
            micPermissionPort = null;
            micPermissionRequestId = null;
            replyMicPermission(port, requestId, PERM_DENIED);
        }
    }

    /** 把麦克风权限结论回给页面；端口可能已经失效，失败只记一行。 */
    private void replyMicPermission(WebMessagePort port, String requestId, String status) {
        if (port == null) return;
        try {
            JSONObject reply = new JSONObject();
            reply.put("v", BRIDGE_PROTOCOL_VERSION);
            reply.put("reply", "micPermission");
            reply.put("id", requestId == null ? "" : requestId);
            reply.put("status", status);
            port.postMessage(new WebMessage(reply.toString()));
        } catch (Throwable ignored) {
            Log.w(TAG, "mic permission reply failed");
        }
    }

    /** 系统录音权限回调：两条等待路径（WebView 请求 / 原生桥请求）一起收尾。 */
    private void handleRecordAudioResult(int[] grantResults) {
        boolean granted = grantResults != null && grantResults.length > 0
                && grantResults[0] == PackageManager.PERMISSION_GRANTED;
        WebMessagePort micPort = micPermissionPort;
        String micId = micPermissionRequestId;
        micPermissionPort = null;
        micPermissionRequestId = null;
        PermissionRequest pending = pendingWebPermissionRequest;
        pendingWebPermissionRequest = null;
        if (pending != null) {
            // 弹框期间页面可能已经导航走：授权了也要按「此刻的顶层来源」复核一遍
            WebView current = web;
            if (granted && current != null && sameOrigin(current.getUrl(), startUrl)) {
                grantWebPermission(pending);
            } else {
                denyWebPermission(pending);
            }
        }
        if (micPort != null) replyMicPermission(micPort, micId, granted ? PERM_GRANTED : PERM_DENIED);
        Log.i(TAG, "record audio permission " + (granted ? PERM_GRANTED : PERM_DENIED));
    }

    /**
     * 页面开始一通通话。
     *
     * 先核验 RECORD_AUDIO 已授权再起前台服务：targetSdk 36 上「麦克风前台服务 + 未授权」
     * 会直接 SecurityException，与其让它崩在服务里，不如在这里就拒绝（页面据此提示去设置里开）。
     */
    private void handleVoiceCallStart(JSONObject msg) {
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            Log.w(TAG, "voice call start refused: record audio not granted");
            return;
        }
        voiceCallAgentName = clampNotificationText(msg.optString("agentName", ""), NOTIFICATION_TITLE_MAX);
        String route = normalizeVoiceCallRoute(msg.optString("route", ""));
        if (!route.isEmpty()) voiceCallRoute = route;
        voiceCallActive = true;
        // 只在前台给常亮：后台留着它等于替用户把屏幕钉亮（onPause 也会清一次）。
        if (activityResumed) {
            voiceCallKeptScreenOn = true;
            syncKeepScreenOn();
            startVoiceCallService();
        } else {
            // 麦克风前台服务要求 App 正在前台才能起（Android 14+ 直接 SecurityException）。
            // 页面不在前台时先不试，等 onResume 补一次——通话本身在页面里照常。
            Log.i(TAG, "voice call service deferred: not resumed");
        }
    }

    private void handleVoiceCallStop() {
        stopVoiceCallService();
        if (voiceCallKeptScreenOn) {
            voiceCallKeptScreenOn = false;
            syncKeepScreenOn();
        }
    }

    /** 只转发路由；没在通话时什么都不做（别让一条迟到的报文改掉下一次通话的默认值）。 */
    private void handleVoiceCallRoute(JSONObject msg) {
        if (!voiceCallActive) return;
        String route = normalizeVoiceCallRoute(msg.optString("route", ""));
        if (route.isEmpty()) {
            Log.w(TAG, "voice call route dropped: bad value");
            return;
        }
        voiceCallRoute = route;
        try {
            Intent intent = new Intent(this, VoiceCallService.class);
            intent.setAction(VoiceCallService.ACTION_SET_ROUTE);
            intent.putExtra(VoiceCallService.EXTRA_ROUTE, route);
            // 用 startForegroundService 而不是 startService：App 在后台时改路由，
            // Android 8+ 会直接用后台启动限制把 startService 拦下。
            startForegroundService(intent);
        } catch (Throwable t) {
            Log.w(TAG, "voice call route forward failed", t);
        }
    }

    /** 叫通话保活服务起来。它不干活，只负责「别被冻」与音频语境。 */
    private void startVoiceCallService() {
        try {
            Intent intent = new Intent(this, VoiceCallService.class);
            intent.setAction(VoiceCallService.ACTION_START_CALL);
            intent.putExtra(VoiceCallService.EXTRA_AGENT_NAME, voiceCallAgentName);
            intent.putExtra(VoiceCallService.EXTRA_ROUTE, voiceCallRoute);
            // 焦点丢失要由页面决定「挂断还是静音」：登记一个弱引用监听（见 VoiceCallService）。
            // 服务回调可能在音频线程上，必须回到 UI 线程再动服务与窗口。
            // 传的必须是字段而不是新 lambda：VoiceCallService 只拿 WeakReference，
            // 现场新建的 lambda 注册完就没有强引用了，一次 GC 之后焦点回调就静默消失。
            VoiceCallService.setAudioFocusListener(voiceCallFocusListener);
            startForegroundService(intent);
        } catch (Throwable t) {
            // 后台启动限制 / 服务被禁用 / 通知被整体关掉都会在这里抛。
            // 「没有保活」不能连累通话本身：页面照样能采能放，只是切后台可能被冻住。
            Log.w(TAG, "voice call service start failed", t);
        }
    }

    /**
     * 停通话保活服务。
     *
     * 无条件调用（不看 voiceCallActive）：Activity 可能正是在「页面还没报停」的时候被销毁的；
     * 也可能服务还在跑，而标志已经被通知栏挂断那条路径清掉了。stopService 对没在跑的服务无害，
     * 漏掉一次却会留下一条永远为真的假通话通知。
     */
    private void stopVoiceCallService() {
        voiceCallActive = false;
        voiceCallAgentName = "";
        try {
            stopService(new Intent(this, VoiceCallService.class));
        } catch (Throwable t) {
            Log.w(TAG, "voice call service stop failed", t);
        }
    }

    /**
     * 通知栏「挂断」进来的动作：先告诉页面收尾（页面负责关 WS / 麦克风轨道 / AudioContext），
     * 再停服务。桥不在（页面还没握手 / 已经导航走）时直接停服务兜底，
     * 否则那条通知会一直挂着。
     */
    private void handleVoiceCallHangup() {
        boolean delivered = false;
        try {
            JSONObject payload = new JSONObject();
            payload.put("v", BRIDGE_PROTOCOL_VERSION);
            payload.put("action", "voiceCallHangup");
            delivered = postBridgeAction(payload);
        } catch (Throwable t) {
            Log.w(TAG, "voice call hangup payload failed");
        }
        stopVoiceCallService();
        if (!delivered) Log.i(TAG, "voice call hangup without page");
    }

    /** 音频焦点被抢（系统来电 / 别的通话类应用）：转给页面，由页面决定挂断还是静音。 */
    private void postVoiceCallAudioFocusLost(boolean permanent) {
        if (!voiceCallActive) return;
        try {
            JSONObject payload = new JSONObject();
            payload.put("v", BRIDGE_PROTOCOL_VERSION);
            payload.put("action", "voiceCallAudioFocusLost");
            payload.put("permanent", permanent);
            if (!postBridgeAction(payload)) Log.i(TAG, "voice call focus lost without page");
        } catch (Throwable t) {
            Log.w(TAG, "voice call focus payload failed");
        }
    }

    /**
     * 下行投递：只往已握手的主帧端口发一条。
     *
     * 桥没就绪时返回 false 而不是排队：这两条下行都是「此刻才有意义」的动作，
     * 一条晚到的挂断只会让页面把下一通电话也挂掉。
     */
    private boolean postBridgeAction(JSONObject payload) {
        WebMessagePort port = bridgePort;
        if (port == null || !bridgeAcked || payload == null) return false;
        try {
            port.postMessage(new WebMessage(payload.toString()));
            return true;
        } catch (Throwable t) {
            Log.w(TAG, "bridge downlink failed");
            return false;
        }
    }

    /** 只认 speaker / earpiece；其余（含空串）当「没给」，交给调用方保留原值。 */
    static String normalizeVoiceCallRoute(String raw) {
        if (VoiceCallService.ROUTE_SPEAKER.equals(raw)) return VoiceCallService.ROUTE_SPEAKER;
        if (VoiceCallService.ROUTE_EARPIECE.equals(raw)) return VoiceCallService.ROUTE_EARPIECE;
        return "";
    }

    /** 页面换了 / Activity 销毁：端口作废，上一轮剩下的重投也一并作废。 */
    private void resetNativeBridge() {
        bridgeRound += 1;
        bridgeAcked = false;
        permissionPort = null;
        permissionRequestId = null;
        micPermissionPort = null;
        micPermissionRequestId = null;
        closeBridgePort();
    }

    private void closeBridgePort() {
        WebMessagePort dying = bridgePort;
        bridgePort = null;
        if (dying == null) return;
        try {
            dying.close();
        } catch (Throwable ignored) {
            // 端口已经失效：没什么可收拾的
        }
    }

    /**
     * RFC 6454 的 origin 序列化：scheme://host[:port]，默认端口省略。
     *
     * postWebMessage 的 targetOrigin 只认这个形状：带路径、带默认端口都可能对不上，
     * 对不上就等于端口投不出去（页面侧 3 秒后降级成「没有原生」）。
     * 纯 JDK 类型，和 normalizeStartUrl 一样可以直接在裸 JVM 上验。
     */
    static String originOf(String raw) {
        if (!isSafeHttpUrl(raw)) return null;
        try {
            URI uri = new URI(raw);
            String host = uri.getHost();
            if (host == null || host.isEmpty()) return null;
            String scheme = uri.getScheme().toLowerCase(Locale.ROOT);
            int port = uri.getPort();
            if ("http".equals(scheme) && port == 80) port = -1;
            if ("https".equals(scheme) && port == 443) port = -1;
            return scheme + "://" + host + (port == -1 ? "" : ":" + port);
        } catch (Exception e) {
            return null;
        }
    }

    /**
     * 通知文案：压成一行、去掉控制字符、按字符数截断。
     * 纯 Java（不碰 android.*），与 normalizeStartUrl 同一规格，可被裸 JVM 测试直接执行。
     */
    static String clampNotificationText(String raw, int max) {
        if (raw == null || max <= 0) return "";
        StringBuilder out = new StringBuilder(Math.min(raw.length(), max));
        for (int i = 0; i < raw.length() && out.length() < max; i += 1) {
            char c = raw.charAt(i);
            if (c == '\n' || c == '\r' || c == '\t') {
                out.append(' ');        // 换行在通知栏里会显示成怪东西
                continue;
            }
            if (Character.isISOControl(c)) continue;
            out.append(c);
        }
        return out.toString().trim();
    }

    /* ------------------------------------------------------------------ */
    /* Activity 生命周期                                                    */
    /* ------------------------------------------------------------------ */

    @Override
    protected void onResume() {
        super.onResume();
        activityResumed = true;
        // 人已经回到屏幕前：壳侧的兜底通知没必要再盯（页面醒来后会自己报，或重新挂号）。
        disarmTurnWatch("resumed");
        // 通话还在：把 onPause 里无条件交还的常亮拿回来（熄屏保活靠系统的 PARTIAL_WAKE_LOCK）。
        if (voiceCallActive) {
            voiceCallKeptScreenOn = true;
            syncKeepScreenOn();
            // 补一次保活：通话是在后台被要求开始的（见 handleVoiceCallStart），
            // 那时不能起麦克风前台服务。重复 start 是幂等的（服务会把兜底计时往后推）。
            startVoiceCallService();
        }
    }

    /** 窗口失焦（拉下通知栏 / 系统对话框 / 别的应用浮在上面）也算「人不在看」。 */
    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        windowFocused = hasFocus;
    }

    @Override
    protected void onPause() {
        activityResumed = false;
        resetBackExitConfirm();
        // 页面看不见了就不该占着屏幕常亮：无条件清掉（不看页面发过什么）。
        // 回到前台由页面重新发一条——生成中会重发，它自己知道还在生成。
        applyKeepScreenOn(false);
        // 已经灭了：标记跟着清，否则 onResume 前的 sync 会以为自己还亮着。
        voiceCallKeptScreenOn = false;
        // 通话中也不得调 web.onPause() / web.pauseTimers()：麦克风采集、TTS 播放、WS 心跳
        // 全靠这条 WebView 继续跑；熄屏后的 CPU 与音频语境由 VoiceCallService 兜住。
        if (web != null) {
            CookieManager.getInstance().flush();
        }
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        shareWorker.shutdownNow();
        turnWatchExecutor.shutdownNow();
        downloadNameWorker.shutdownNow();
        while (!pendingShares.isEmpty()) discardShareFiles(pendingShares.removeFirst());
        // 本 Activity 拥有的两处原生对话框：dismiss 后立即断开字段引用
        if (urlDialog != null && urlDialog.isShowing()) urlDialog.dismiss();
        urlDialog = null;
        if (foreignPageDialog != null && foreignPageDialog.isShowing()) foreignPageDialog.dismiss();
        foreignPageDialog = null;

        // WebView 必须先离屏再销毁；置空后迟到的回调不再摸旧实例
        WebView dyingWeb = web;
        web = null;
        if (dyingWeb != null) {
            dyingWeb.stopLoading();
            ViewParent parent = dyingWeb.getParent();
            if (parent instanceof ViewGroup) ((ViewGroup) parent).removeView(dyingWeb);
            dyingWeb.destroy();
        }

        // 文件选择器还举着页面 callback：按既有取消路径回 null，并清空状态
        if (fileCallback != null) finishFileChooser(null);

        resetNativeBridge();
        // 麦克风：还挂在系统权限框上的 WebView 请求必须拒掉，否则页面会一直等一个不会来的回复。
        denyPendingWebPermission();
        // Activity 没了，盯梢的计时器也跟着没了（下面那段会清空 bridgeHandler）。
        // 保活服务必须同时收掉：没人 disarm 的话它会一直挂着那条「正在等待」的通知。
        stopDiagHeartbeat();
        stopTurnWatchService();
        // 通话保活同理：Activity 被回收后没人会来停它，那条「正在通话」会永远挂着，
        // 麦克风指示灯也一直亮着。
        stopVoiceCallService();
        // 回合状态下一次查询的定时器挂在 bridgeHandler 上，下面那句
        // removeCallbacksAndMessages(null) 会把它一并取消；已经飞出去的那一拍回来时
        // 会被 onTurnStateSample 的代次与 isDestroyed 两道闸挡掉，不用在这里另起一条清理路径。
        if (bridgeHandler != null) {
            bridgeHandler.removeCallbacksAndMessages(null);
            bridgeHandler = null;
        }
        super.onDestroy();
    }
}
