/**
 * 会话 → 连接 的回收索引。
 *
 * 网关的 WebSocket 隧道在握手时只校验一次会话，之后是纯字节中继。会话被撤销（登出、
 * 过期、密码或角色变更、条目被淘汰）时，HTTP 那边每个请求都即时 401，WS 这边却没有
 * 对应机制——已经建好的隧道会继续双向中继，把消息正文和卡片事件推给一个失效的登录态。
 *
 * 只靠客户端自己关页不够：那要求用户还停在那个页面上。真正需要的是服务端在撤销会话时
 * 精确收掉它名下的连接，而不碰同一进程里别人的会话。
 *
 * 索引里只放 tokenHash（会话令牌的 sha256 摘要，不可逆）和一组 close 回调，不存令牌原文，
 * 也不写日志。
 */

/**
 * @returns {{
 *   add: (sessionKey: string, close: () => void) => () => void,
 *   revoke: (sessionKey: string) => number,
 *   countFor: (sessionKey: string) => number,
 *   size: () => number,
 * }}
 */
export function createSessionConnectionRegistry() {
  /** @type {Map<string, Set<() => void>>} */
  const bySession = new Map();

  const noop = () => {};

  /**
   * 登记一条连接。返回注销函数，重复调用无害。
   *
   * 注销必须由连接自己的收尾路径调用（自然断开、上游断开、超时都走同一条）——
   * 否则索引会越长越大，撤销时还会对已经关闭的 socket 再关一次。
   *
   * @param {string} sessionKey
   * @param {() => void} close
   */
  function add(sessionKey, close) {
    if (!sessionKey || typeof close !== 'function') return noop;
    let set = bySession.get(sessionKey);
    if (!set) {
      set = new Set();
      bySession.set(sessionKey, set);
    }
    // 同一条连接重复登记（理论上不该发生）也只留一份，撤销时不会关两次。
    set.add(close);
    return () => {
      const current = bySession.get(sessionKey);
      if (!current) return;
      current.delete(close);
      if (current.size === 0) bySession.delete(sessionKey);
    };
  }

  /**
   * 收掉某个会话名下的全部连接，返回实际触发的条数。
   *
   * 先摘表再调用：close 回调自己会走收尾路径，收尾里可能回头调 add/注销，
   * 边遍历边改同一张表会漏掉元素或重复调用。
   *
   * @param {string} sessionKey
   */
  function revoke(sessionKey) {
    if (!sessionKey) return 0;
    const set = bySession.get(sessionKey);
    if (!set || set.size === 0) {
      bySession.delete(sessionKey);
      return 0;
    }
    const closers = [...set];
    bySession.delete(sessionKey);
    for (const close of closers) {
      try {
        close();
      } catch {
        // 单条隧道收尾失败不能拦住同一会话下的其它几条
      }
    }
    return closers.length;
  }

  function countFor(sessionKey) {
    if (!sessionKey) return 0;
    const set = bySession.get(sessionKey);
    return set ? set.size : 0;
  }

  function size() {
    let total = 0;
    for (const set of bySession.values()) total += set.size;
    return total;
  }

  return { add, revoke, countFor, size };
}
