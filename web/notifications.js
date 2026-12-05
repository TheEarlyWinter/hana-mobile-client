/* web/notifications.js — 「这一轮答完了」的手机通知
 *
 * 只做一件判断：一轮回复结束时，该不该弹一条系统通知，弹什么字。
 * 真正的发送交给注入的 notify()（移动端是 native-bridge → 原生通知；桌面浏览器里
 * 什么都没有，于是安静降级——这条链路上不许抛错，也不许把页面弄崩）。
 *
 * 权威信号是 `stream_turn_end`（由 event-router 的 onTurnEnd 注入点转成 info）：
 *   { sessionId, sessionPath, streamId, aborted, truncated }
 * 它没有 title、没有正文、也没有 failed——所以文案只按「完成 / 被截断」两档，
 * 绝不把回复正文塞进通知（锁屏上是公开可见的）。
 *
 * 四条规矩：
 *  1. 前台不发：人正看着屏幕，通知栏再来一条只是噪音；
 *  2. 同一 sessionId+streamId 只发一次：stream_turn_end 与 turn_end 可能都到；
 *  3. aborted 不发：用户自己按的停止，不该被通知「完成了」；
 *  4. 权限问过一次就不再问：denied / unsupported 之后一律不再请求。
 *
 * 契约：
 *   createNotifications({ notify, requestPermission, isForeground, agentName, now,
 *                        armTimer, stopTimer }) -> {
 *     onTurnEnd(info): Promise<'sent'|'skipped-…'|'unsupported'|'ignored'|'error'>,
 *       先判定后撤壳：页面确实接手了这一轮（发出 / 明确轮不到它发）才 disarm；
 *       没能发出（权限没批 / 桥断 / 出错）时把壳的盯梢留着兜底。
 *     ensurePermission(): Promise<'granted'|'denied'|'unsupported'|'pending'|'unknown'>,
 *     arm(info): Promise<boolean>,     // 这一轮交给壳盯（WebView 被冻结时由它来报）
 *     disarm(): void,                  // 不用盯了
 *     noteShellAnnounced(info): void,  // 壳自己报过了：同一轮不再重发
 *     armedSession(): string,
 *     permissionState(): string,
 *     reset(): void,
 *   }
 *
 * 为什么要把决定交给壳：App 切到后台后 WebView 会被系统冻结，这个模块里的判断与 await
 * 全部停摆——「回复完成」因此永远发不出来。所以页面在还活着的时候先向壳「挂号」（arm），
 * 壳每几秒问一次网关的回合状态；一旦看见「在跑 → 不跑了」，壳自己弹通知，并把回执发回来。
 * 页面活着时仍然走原来的 decide 路径，两条路用同一个回合（会话）去重，不会双发。
 */

/** 助手名拿不到时的兜底（原生通知的标题）。 */
const DEFAULT_AGENT_NAME = 'Hana';
/** 默认正文：只说「完成了」，不塞正文摘要。 */
export const BODY_DONE = '回复已完成';
/** 被截断（stopReason:"length"）时的正文：让用户知道还有内容没生成完。 */
export const BODY_TRUNCATED = '回复被截断，可能还没写完';
/** 记多少个已发过的回合；再多也没意义，只防内存无限长。 */
const MAX_REMEMBERED_TURNS = 64;
/** 没有 streamId 时靠时间窗去重：两个结束事件通常前后脚到。 */
const NO_STREAM_ID_MIN_GAP_MS = 1500;
/** 权限没结论（原生超时没回执）时隔多久再问一次，别每轮都问。 */
const PERMISSION_RETRY_MS = 60000;
/**
 * 壳报「我弹过了」之后，多久内不再由页面自己弹。
 *
 * 外壳的轮询与页面的收尾可能前后脚到（页面刚好在这时醒过来），这一层把重复压掉；
 * 就算真撞上了，原生那条通知用的是固定 ID，也会收成一条——这里只是不要白响一次。
 */
const SHELL_ANNOUNCE_WINDOW_MS = 120000;

/** 默认的「前台」判断：页面可见就算人在看。Android WebView 切后台会给 hidden。 */
function defaultIsForeground() {
  const doc = typeof document === 'undefined' ? null : document;
  if (!doc) return true;
  return doc.visibilityState !== 'hidden';
}

/**
 * @param {object} options
 * @param {(title: string, body: string) => (boolean|Promise<boolean>)} [options.notify]
 *   发一条通知。返回 false / 抛错都算没发出去。
 * @param {() => Promise<'granted'|'denied'|'unsupported'|'unknown'>} [options.requestPermission]
 *   要通知权限。没有原生桥时应返回 'unsupported'。
 * @param {() => boolean} [options.isForeground]
 * @param {string|(() => string)} [options.agentName] 标题用的助手名
 * @param {() => number} [options.now] 测试用的时钟
 * @param {(info: {session: string, path?: string, title: string}) => (boolean|Promise<boolean>)} [options.armTimer]
 *   把这一轮交给壳盯（原生桥的 armTurn）。没有壳时应安静地返回 false。
 * @param {() => void} [options.stopTimer] 让壳别再盯（原生桥的 disarmTurn）。
 */
export function createNotifications({
  notify = () => false,
  requestPermission = async () => 'unsupported',
  isForeground = defaultIsForeground,
  agentName = DEFAULT_AGENT_NAME,
  now = () => Date.now(),
  armTimer = () => false,
  stopTimer = () => {},
} = {}) {
  /** 已经发过通知的回合：sessionId|streamId（或 |seq:n）。 */
  const seen = new Set();
  /** 权限状态机：unknown → pending → granted / denied / unsupported。 */
  let permission = 'unknown';
  let permissionInFlight = null;
  let permissionRetryAt = 0;
  /** 上一次真的发出去的时间，只给「没有 streamId」的去重兜底用。 */
  let lastSentAt = 0;
  /** 已经交给壳盯的会话（id 或会话路径）；空串表示没盯。 */
  let armed = '';
  /** 壳报「已经弹过」的会话与时间：同一轮页面不再弹。 */
  let shellAnnounced = '';
  let shellAnnouncedAt = 0;

  function agentTitle() {
    const raw = typeof agentName === 'function' ? agentName() : agentName;
    const text = typeof raw === 'string' ? raw.trim() : '';
    return text || DEFAULT_AGENT_NAME;
  }

  function remember(key) {
    seen.add(key);
    if (seen.size <= MAX_REMEMBERED_TURNS) return;
    // Set 记住插入顺序，删最早那条就行。
    const oldest = seen.values().next().value;
    seen.delete(oldest);
  }

  /**
   * 会话标识：id 优先，没有就用会话路径（真机上同一个会话的两个字段都在）。
   * 壳侧就按这个字符串盯「这个会话还在不在跑」。
   */
  function sessionKey(info) {
    if (!info || typeof info !== 'object') return '';
    const id = typeof info.sessionId === 'string' ? info.sessionId.trim() : '';
    if (id) return id;
    return typeof info.sessionPath === 'string' ? info.sessionPath.trim() : '';
  }

  /**
   * 回合指纹。缺 streamId 时退到 seq；两样都没有就只能靠时间窗（见 onTurnEnd）。
   * session 部分用 sessionId，没有就用 sessionPath——同一个会话的两个字段。
   */
  function turnKey(info) {
    const session = info.sessionId || info.sessionPath || '';
    const stream = info.streamId
      || (typeof info.seq === 'number' ? 'seq:' + info.seq : '');
    return stream ? session + '|' + stream : '';
  }

  function settlePermission(result) {
    if (result === 'granted' || result === 'denied' || result === 'unsupported') {
      permission = result;
      return;
    }
    // 'unknown'：原生没回执（用户可能还开着系统权限框）。保持「没结论」，过一会儿再问。
    permissionRetryAt = now() + PERMISSION_RETRY_MS;
  }

  /** 懒请求：第一次真要发通知时才要权限；同一时刻只发一次请求。 */
  async function ensurePermission() {
    if (permission === 'granted' || permission === 'denied' || permission === 'unsupported') {
      return permission;
    }
    if (permissionInFlight) return permissionInFlight;
    if (now() < permissionRetryAt) return 'pending';
    permissionInFlight = (async () => {
      let result = 'unsupported';
      try {
        result = await requestPermission();
      } catch (err) {
        // 桥断了之类：当不支持，别让异常冒到页面。
        console.warn('[notify] 请求通知权限失败', err);
        result = 'unsupported';
      }
      settlePermission(result);
      return permission;
    })();
    try {
      return await permissionInFlight;
    } finally {
      permissionInFlight = null;
    }
  }

  async function send(title, body) {
    try {
      const result = await notify(title, body);
      return result !== false;
    } catch (err) {
      console.warn('[notify] 发送通知失败', err);
      return false;
    }
  }

  /**
   * 一轮回复结束。永远不抛错、永远 resolve（event-router 里是同步调用，抛出来会变成
   * 页面顶上的未捕获异常横幅）。返回值只给测试和排错看。
   */
  /**
   * 这些判定结果 = 页面已经接手了这一轮：要么真把通知发出去了，要么明确轮不到
   * 页面发（人在前台 / 壳已报过 / 用户自己停的 / 重复帧 / 无效事件）。此时壳收工。
   * 反之（skipped-permission / unsupported / skipped-bridge / error）页面什么都没
   * 发出去，盯梢必须留给壳，让壳的轮询继续兜底。
   */
  const DISARM_VERDICTS = new Set([
    'sent',
    'skipped-foreground',
    'skipped-shell',
    'skipped-aborted',
    'skipped-duplicate',
    'ignored',
  ]);

  async function onTurnEnd(info) {
    // 先判后撤：页面确实接手了这一轮，才让壳收工。原来的「先撤后判」有条真实
    // 事故路径——页面先把壳停掉，自己的 decide() 又因权限没批 / 桥断了没发出
    // 通知，两边就都没发。
    // 时序上这也是必须的：若 decide() await 期间 WebView 被系统冻结，disarm 这条
    // 消息根本发不出去，壳于是继续盯——这正是冻结场景下想要的结果。
    // 双发的风险由原生侧的固定通知 ID 与 noteShellAnnounced 的会话级去重兜住。
    const verdict = await decide(info);
    if (DISARM_VERDICTS.has(verdict)) disarm();
    // 每轮一行，看得出到底是因为什么没发（日志会转发到 logcat 的 HanaWebConsole）。
    console.info(`[notify] 回合结束 → ${verdict}${DISARM_VERDICTS.has(verdict) ? '' : '（壳继续盯）'}`);
    return verdict;
  }

  async function decide(info) {
    try {
      if (!info || typeof info !== 'object') return 'ignored';
      // 用户自己按的停止：不该被通知「完成了」。
      if (info.aborted === true) return 'skipped-aborted';

      const key = turnKey(info);
      if (key) {
        if (seen.has(key)) return 'skipped-duplicate';
        remember(key);
      } else {
        // 两个字段都没有：只能靠时间窗挡住「同一轮的两个结束事件」。
        const at = now();
        if (at - lastSentAt < NO_STREAM_ID_MIN_GAP_MS) return 'skipped-duplicate';
      }

      // 人正看着屏幕：不打扰。
      if (isForeground()) return 'skipped-foreground';

      // 壳已经替这一轮报过了（WebView 刚解冻就是这种情形）：不再重发。
      if (shellAnnounced && shellAnnounced === sessionKey(info)
        && now() - shellAnnouncedAt < SHELL_ANNOUNCE_WINDOW_MS) return 'skipped-shell';

      const state = await ensurePermission();
      if (state !== 'granted') return state === 'unsupported' ? 'unsupported' : 'skipped-permission';

      const body = info.truncated === true ? BODY_TRUNCATED : BODY_DONE;
      const sent = await send(agentTitle(), body);
      if (!sent) return 'skipped-bridge';
      lastSentAt = now();
      return 'sent';
    } catch (err) {
      console.warn('[notify] 回合结束处理失败', err);
      return 'error';
    }
  }

  /**
   * 把这一轮交给原生壳盯。
   *
   * 调用时机是「这一轮真的开始了」（发出去了 / 宿主报了 busy）：这时页面肯定活着，
   * 能把挂号信息递到壳；之后哪怕 WebView 被冻结，壳也会自己盯着。
   * 会话坐标两个都给（id 与会话路径）：真机上整轮终态帧常常只带 sessionPath，
   * 而页面手上是 sessionId——只给一个就会有一边永远对不上。两个都没有就什么也不做。
   */
  async function arm(info) {
    const session = sessionKey(info);
    if (!session) return false;
    // 新的一轮开始：上一轮「壳已经报过」的记录不再适用，否则同一会话连着两轮会少报一次。
    shellAnnounced = '';
    shellAnnouncedAt = 0;
    armed = session;
    const path = typeof info?.sessionPath === 'string' ? info.sessionPath.trim() : '';
    try {
      return (await armTimer({ session, path: path === session ? '' : path, title: agentTitle() })) !== false;
    } catch (err) {
      // 桥断了之类：没有壳侧兜底，回到只有页面自己报的老路径。
      console.warn('[notify] 交给壳盯失败', err);
      return false;
    }
  }

  /** 让壳别再盯。重复调用无害：壳那边收不到也不会出错。 */
  function disarm() {
    armed = '';
    try {
      stopTimer();
    } catch (err) {
      console.warn('[notify] 停止壳侧盯梢失败', err);
    }
  }

  /**
   * 壳发来的「我自己弹过了」。
   *
   * 为什么记会话而不是记单个回复：壳只知道「哪个会话从在跑变成不跑了」，
   * 它手上没有 streamId。所以记到「这一轮」这个粒度，并在 arm() 时清掉。
   */
  function noteShellAnnounced(info) {
    shellAnnounced = sessionKey(info) || armed;
    shellAnnouncedAt = now();
  }

  function reset() {
    seen.clear();
    permission = 'unknown';
    permissionInFlight = null;
    permissionRetryAt = 0;
    lastSentAt = 0;
    armed = '';
    shellAnnounced = '';
    shellAnnouncedAt = 0;
  }

  return {
    onTurnEnd,
    ensurePermission,
    arm,
    disarm,
    noteShellAnnounced,
    armedSession: () => armed,
    permissionState: () => permission,
    reset,
  };
}
