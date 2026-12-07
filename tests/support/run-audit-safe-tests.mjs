#!/usr/bin/env node
/**
 * 最终审计安全回归运行器。
 *
 * 固定字面量 allowlist；每个入口用当前 node 独立进程、串行执行，spawnSync 超时 60 秒；
 * 子进程只继承最小系统环境，不继承 HANA_*、token、NODE_OPTIONS 等。
 * 只终止超时的直接子进程，不做进程树清理、taskkill、删除或浏览器操作。
 *
 * 用法：
 *   node tests/support/run-audit-safe-tests.mjs --list        # 逐行打印清单，末行 count=N
 *   node tests/support/run-audit-safe-tests.mjs --manifest    # 打印清单与豁免名单（JSON），不跑测试
 *   node tests/support/run-audit-safe-tests.mjs              # 串行跑清单里的每个入口
 *   node tests/support/run-audit-safe-tests.mjs --shard 2/4  # 只跑本片（按清单下标取模，片间耗时更均）
 *
 * 分片只影响「这次跑哪几条」，不影响清单本身：--list / --manifest 永远给全量，
 * 退出码只看本片结果。四片并行≈把墙钟压到四分之一（单条仍串行，不抢端口/不吃满 CPU）。
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const TIMEOUT_MS = 60_000;

// 入口条数以 `--list` 末尾的 count= 为准：
// baseline + 历次已审查的旧入口 + 各轮新增审计入口 + Luna 的
// audit_web_async_regressions + 自我登记的 tests/audit_manifest_sync.test.mjs，是一个人工
// 维护的固定子集（不等于 scripts/run-all-tests.mjs 的目录自动发现：那边收录全部
// tests/*.test.mjs）。名单按仓库的 .sort() 顺序排（UTF-16：'-' < '.' < '_'），新增测试
// 文件必须显式加进来，否则不会被审计门禁跑到。
// 运行时不读取 summary，也不扫描 tests/ 目录。
//
// 2026-11-10：原 20 条专属豁免里 18 条在本机逐条实跑通过（网关 9 条 1.8–21.5s、浏览器 5 条
// 1.4–16.0s、PowerShell/JDK 4 条约 70s，合计 114.2s + release_preflight/url_guard 实测），
// 已全部收进清单：清单 176 → 194。剩 2 条嵌套 runner 保留（会跑全量，实测理由见下）。
// 门禁因此变长，加了 --shard i/n 分片（按清单下标取模，四片≈把墙钟压到四分之一）。
//
// I5-1：原 34 条 OFFLINE 豁免已逐个执行 `node tests/<file>`，本机 Win32 全部通过；静态检查未发现
// 真实进程、端口、浏览器、PowerShell/JDK 或外部网络依赖，网络/WebSocket 由夹具替身处理。
// 慢项实测单独说明：feed_integration 15.8s、foreground_resume 14.9s、draft_wiring 9.4s、
// file_preview_navigation 3.2s、ws_ready_ui 3.2s；34 条合计约 55s。保留在常规清单，实测旧清单
// 耗时为 212.8s，按直接实跑增量估算约 268s，低于 300s；未拆分或绕开门禁。
//
// 门禁定位是「快速、离线、稳定」的固定子集，不是全量跑：2026-11 有一次把清单从 107 条扩到
// 156 条（几乎整目录，含要起网关、单例 20~40 秒的用例），整段被回退。所以未纳入门禁的文件
// 一律登记在下面的 EXEMPTIONS 里并写明分组理由，而不是塞进 ALLOWLIST。
// `tests/audit_manifest_sync.test.mjs` 负责盯住这件事：磁盘上每个 tests/*.test.mjs 必须
// 出现在 ALLOWLIST 或 EXEMPTIONS 里，两边的死条目/重复项/排序问题都会让它变红。
const ALLOWLIST = Object.freeze([
  'tests/abort_pending.test.mjs',
  'tests/abort_queue.test.mjs',
  'tests/action_confirmation.test.mjs',
  'tests/active_session_action_mutation.test.mjs',
  'tests/activity_feature.test.mjs',
  'tests/agent_carousel.test.mjs',
  'tests/agent_label.test.mjs',
  'tests/android_back_features.test.mjs',
  'tests/android_back_history.test.mjs',
  'tests/android_call_screen_save.test.mjs',
  'tests/android_diag_heartbeat.test.mjs',
  'tests/android_security.test.mjs',
  'tests/android_shell.test.mjs',
  'tests/android_turn_sample_order.test.mjs',
  'tests/android_turn_watch_origin.test.mjs',
  'tests/archive_feature.test.mjs',
  'tests/attach.test.mjs',
  'tests/attach_concurrency.test.mjs',
  'tests/attach_files.test.mjs',
  'tests/audit_android_destroy.test.mjs',
  'tests/audit_android_download_name.test.mjs',
  'tests/audit_android_manifest.test.mjs',
  'tests/audit_gateway_filename.test.mjs',
  'tests/audit_gateway_owner_cut.test.mjs',
  'tests/audit_gateway_ws_backpressure.test.mjs',
  'tests/audit_gateway_ws_handshake.test.mjs',
  'tests/audit_manifest_sync.test.mjs',
  'tests/audit_web_async_regressions.test.mjs',
  'tests/autostart.test.mjs',
  'tests/avatar_cache.test.mjs',
  'tests/avatar_pack.test.mjs',
  'tests/avatar_pack_client.test.mjs',
  'tests/avatar_view.test.mjs',
  'tests/back_entry.test.mjs',
  'tests/bug_empty_hint.test.mjs',
  'tests/bug_md_preview.test.mjs',
  'tests/bug_mobile_css.test.mjs',
  'tests/bug_nav_setup.test.mjs',
  'tests/bugs_regression.test.mjs',
  'tests/build_sdk_selection.test.mjs',
  'tests/card_bridge.test.mjs',
  'tests/card_controller.test.mjs',
  'tests/card_document_channel.test.mjs',
  'tests/card_first_frame.test.mjs',
  'tests/card_package_reference.test.mjs',
  'tests/card_runtime.test.mjs',
  // 待决审批：闲聊/通话共用队列（事件、水合、提交与收尾）
  'tests/casual_approvals.test.mjs',
  // 闲聊附件：类型判定 / 体积与数量闸 / 上传与代次隔离（纯模块，零 DOM）
  'tests/casual_attach.test.mjs',
  'tests/casual_boot_badge.test.mjs',
  // 通话链路：音频引擎与协议客户端不碰真实设备与网络，状态机与界面全程假件注入
  'tests/casual_call_audio.test.mjs',
  'tests/casual_call_cancel.test.mjs',
  'tests/casual_call_client.test.mjs',
  'tests/casual_call_integration.test.mjs',
  'tests/casual_call_intent_epoch.test.mjs',
  'tests/casual_call_native_cards.test.mjs',
  'tests/casual_call_ownership.test.mjs',
  'tests/casual_call_store.test.mjs',
  'tests/casual_call_view.test.mjs',
  // 卡片挂载器：内联 / 包引用 / 降级三条路，纯假件
  'tests/casual_card_renderer.test.mjs',
  'tests/casual_client.test.mjs',
  'tests/casual_integration.test.mjs',
  // 独立本机 headless Chrome + 独立 profile + 合成纯文本：闲聊面板真实 CSS 下的键盘让位几何，
  // 不连宿主、不读认证、不发消息；浏览器缺失按失败处理。
  'tests/casual_keyboard_layout.test.mjs',
  'tests/casual_stickers.test.mjs',
  'tests/casual_store.test.mjs',
  'tests/casual_view.test.mjs',
  'tests/chat_panel.test.mjs',
  'tests/chat_phase2_ux.test.mjs',
  'tests/chat_renderer_history_live.test.mjs',
  // 真 router/renderer + 假 DOM：同身份历史尾部续流、拒绝边界和完成通知。
  'tests/chat_renderer_resume_tail.test.mjs',
  // 真 renderer/view + 假 DOM 几何与注入时钟：条件报备、前插保位和实时续写，不启动浏览器。
  'tests/chat_renderer_scroll_reporting.test.mjs',
  'tests/chat_renderer_serene.test.mjs',
  'tests/chat_view_mode.test.mjs',
  'tests/chat_view_mode_integration.test.mjs',
  'tests/code_copy.test.mjs',
  'tests/code_folder_picker.test.mjs',
  'tests/code_panel.test.mjs',
  'tests/composer_controller.test.mjs',
  'tests/composer_ime.test.mjs',
  'tests/composer_layout.test.mjs',
  'tests/connection_banner.test.mjs',
  'tests/conversation_new_session.test.mjs',
  'tests/css_structure.test.mjs',
  'tests/css_vars.test.mjs',
  'tests/desk_activity_proxy.test.mjs',
  'tests/devtools_attach_cleanup.test.mjs',
  // 产物哈希与缓存分级：只起本机 loopback 静态服务 + 跑两次构建，不碰真网关也不开浏览器。
  'tests/devtools_dry_run.test.mjs',
  // 纯函数模块 + 注入时钟：不起服务、不碰 DOM、不开浏览器。
  'tests/diagnostics.test.mjs',
  // 假 DOM 与注入清单：区分本页实际加载资源和服务器发布资源，不启动浏览器。
  'tests/diagnostics_panel_assets.test.mjs',
  'tests/dist_cache.test.mjs',
  'tests/draft_store.test.mjs',
  'tests/draft_wiring.test.mjs',
  'tests/echo_guard.test.mjs',
  'tests/export_truncation_marker.test.mjs',
  'tests/features_registry.test.mjs',
  'tests/feed_client.test.mjs',
  'tests/feed_controller.test.mjs',
  'tests/feed_conversation.test.mjs',
  'tests/feed_entry_layout.test.mjs',
  'tests/feed_full_reader.test.mjs',
  'tests/feed_full_reader_browser.test.mjs',
  'tests/feed_gateway.test.mjs',
  'tests/feed_integration.test.mjs',
  'tests/feed_read_tracker.test.mjs',
  'tests/feed_summary.test.mjs',
  'tests/feed_view.test.mjs',
  'tests/file_preview_generation.test.mjs',
  'tests/file_preview_limits.test.mjs',
  'tests/file_preview_navigation.test.mjs',
  'tests/file_roots_mounts.test.mjs',
  'tests/file_source.test.mjs',
  'tests/finished_notice.test.mjs',
  'tests/foreground_idle_reconcile.test.mjs',
  'tests/foreground_reconcile_recover.test.mjs',
  'tests/foreground_resume.test.mjs',
  'tests/gateway-boundary.test.mjs',
  'tests/gateway-card-token.test.mjs',
  'tests/gateway-config-input.test.mjs',
  'tests/gateway-owner-session.test.mjs',
  'tests/gateway-path-cookie.test.mjs',
  'tests/gateway-proxy-lifecycle.test.mjs',
  'tests/gateway-routing.test.mjs',
  'tests/gateway-security.test.mjs',
  'tests/gateway-supervise.test.mjs',
  'tests/gateway_auth_abort.test.mjs',
  // 卡片包托管：假上游 + 本地网关，验路径/鉴权/令牌/清洗与注入
  'tests/gateway_card_package_host.test.mjs',
  'tests/gateway_compression.test.mjs',
  'tests/gateway_file_streaming.test.mjs',
  'tests/gateway_file_upload.test.mjs',
  'tests/gateway_launcher_ownership.test.mjs',
  'tests/gateway_local_auth.test.mjs',
  'tests/gateway_local_auth_revoke.test.mjs',
  'tests/gateway_logger.test.mjs',
  'tests/gateway_process_identity.test.mjs',
  'tests/gateway_session_connections.test.mjs',
  'tests/gateway_status_cert.test.mjs',
  'tests/gateway_stop_mock.test.mjs',
  'tests/gateway_tunnel_config_precedence.test.mjs',
  'tests/gateway_tunnel_detach.test.mjs',
  // 回合状态（手机壳在 WebView 冻结时靠它报完成）：纯状态机 + 本进程内的假上游 socket，不起真网关。
  'tests/gateway_turn_state.test.mjs',
  'tests/gateway_workspace_search.test.mjs',
  'tests/gateway_ws_frame_log.test.mjs',
  // 假 DOM + 注入 api，不连网关、不读真实配置。
  'tests/governance_panel.test.mjs',
  'tests/harness_dom.test.mjs',
  // 合成历史基准的 CLI/统计契约，不执行千轮采样；无浏览器场景必须明确未测。
  'tests/history_benchmark_contract.test.mjs',
  'tests/history_fresh_sync.test.mjs',
  'tests/history_pager.test.mjs',
  'tests/history_pager_busy_kind.test.mjs',
  'tests/history_pager_extra_query.test.mjs',
  'tests/history_pager_open_context.test.mjs',
  'tests/history_pager_retry.test.mjs',
  'tests/history_pagination_integration.test.mjs',
  'tests/history_pagination_view.test.mjs',
  // 真 Edge 夹具（隔离 loopback + 临时 profile + 随机端口）：验加载更早前插 8 条后原阅读段落
  // 是否仍落在同一可见点；没有浏览器时打 SKIP 行退出 0。
  'tests/history_prepend_anchor_layout.test.mjs',
  // 真 Edge 夹具（隔离 loopback + 临时 profile + 随机端口）：验旧长轮次首次恢复时的阅读跳位；
  // 没有浏览器时打 SKIP 行退出 0。
  'tests/history_read_anchor_layout.test.mjs',
  'tests/history_reload.test.mjs',
  'tests/home_attach.test.mjs',
  'tests/home_companion_meta.test.mjs',
  'tests/home_composer_parity.test.mjs',
  'tests/home_send_reliability.test.mjs',
  'tests/home_widgets.test.mjs',
  'tests/http_client.test.mjs',
  'tests/image_save.test.mjs',
  'tests/image_viewer_wiring.test.mjs',
  'tests/keyboard_scroll.test.mjs',
  'tests/layout_diagnostic.test.mjs',
  'tests/lightbox.test.mjs',
  'tests/load_history_ordering.test.mjs',
  'tests/local_send_visibility.test.mjs',
  'tests/login_controller.test.mjs',
  'tests/login_integration.test.mjs',
  'tests/login_view.test.mjs',
  'tests/logout_features_cleanup.test.mjs',
  'tests/math_render.test.mjs',
  'tests/md.test.mjs',
  'tests/md_quote.test.mjs',
  'tests/message_actions.test.mjs',
  'tests/message_actions_quote.test.mjs',
  // 真 Edge/Chrome 触控夹具（隔离 loopback + 临时 profile + 随机调试端口）：加载生产菜单模块与
  // 浮卡 CSS，只用 CDP touchStart/touchMove/touchEnd 验卡外滑动滚正文、外点不穿透、卡内动作与
  // destroy 清理；不连宿主。`--serve-only` 只挂 127.0.0.1 静态夹具（不起浏览器）供手机原生手势复验。
  'tests/message_branch_touch_layout.test.mjs',
  'tests/message_search.test.mjs',
  'tests/mobile_integration.test.mjs',
  // 假 DOM + 注入 fetch：验证首页与对话内快捷模型与思考弹层，不连网关。
  'tests/model_picker.test.mjs',
  'tests/module_preload.test.mjs',
  'tests/mood_event.test.mjs',
  'tests/native_bridge.test.mjs',
  'tests/native_bridge_open_session.test.mjs',
  'tests/native_bridge_save_image.test.mjs',
  'tests/native_bridge_share.test.mjs',
  'tests/new_session_label.test.mjs',
  'tests/new_session_single_flight.test.mjs',
  'tests/notifications.test.mjs',
  'tests/notify_open_session_wiring.test.mjs',
  'tests/outbox.test.mjs',
  'tests/p1_14_perf_guards.test.mjs',
  'tests/p2_anchored_popover.test.mjs',
  'tests/p2_session_context.test.mjs',
  'tests/p2_session_export.test.mjs',
  'tests/pdf_preview.test.mjs',
  'tests/pending_follow_intent.test.mjs',
  'tests/pending_state.test.mjs',
  'tests/perf_optimizations.test.mjs',
  'tests/phase2_nav_setup.test.mjs',
  'tests/pixel_bloom.test.mjs',
  'tests/post_reply_scroll_stability.test.mjs',
  'tests/pptx_preview.test.mjs',
  'tests/probe_upstream.test.mjs',
  'tests/protocol.test.mjs',
  // PowerShell 5.1 开箱兼容：静态扫 BOM 与 PS7 专属写法，再真的交给 powershell.exe 跑三个入口。
  // 2s 量级；非 Windows 或执行策略禁止跑 .ps1 时只做静态部分并打 SKIP。
  'tests/ps51_script_compat.test.mjs',
  'tests/quote_bar.test.mjs',
  'tests/quote_consumption.test.mjs',
  'tests/quote_wiring.test.mjs',
  'tests/recent_sessions.test.mjs',
  'tests/reference_block.test.mjs',
  'tests/release_preflight.test.mjs',
  'tests/release_write_order.test.mjs',
  'tests/renderer_parts.test.mjs',
  'tests/renderer_state.test.mjs',
  'tests/scroll_card_intent.test.mjs',
  'tests/scroll_memory.test.mjs',
  'tests/scroll_pin.test.mjs',
  'tests/scroll_pin_gesture.test.mjs',
  'tests/scroll_to_bottom.test.mjs',
  'tests/search_jump.test.mjs',
  'tests/search_jump_assembly.test.mjs',
  'tests/search_metadata_contract.test.mjs',
  'tests/send_controller.test.mjs',
  'tests/send_race.test.mjs',
  'tests/serene_ops.test.mjs',
  // 独立本机浏览器 + 合成内容：真实摘要布局/点击，保留运行目录，不连真实会话。
  'tests/serene_summary_layout.test.mjs',
  'tests/session_actions.test.mjs',
  // 假 DOM + 真 renderer：历史消息可靠节点身份（entryId / turnInputEntryId），不连网关。
  'tests/session_branch_targets.test.mjs',
  // 注入假 api / 假视图：子对话查询、创建互斥、归属守卫与异常分类，不连宿主。
  'tests/session_branches.test.mjs',
  // 假 DOM + 注入 api：菜单快照、长超时路由、Code fork 命名空间继承、返回主会话与退层。
  'tests/session_branches_integration.test.mjs',
  // 假 DOM 视图：懒建、纯文本防注入、关闭退焦与状态清零，不发请求。
  'tests/session_branches_view.test.mjs',
  'tests/session_controls.test.mjs',
  'tests/session_digest.test.mjs',
  'tests/session_export.test.mjs',
  'tests/session_file_download.test.mjs',
  'tests/session_file_read.test.mjs',
  'tests/session_list_controller.test.mjs',
  'tests/session_list_view.test.mjs',
  'tests/session_namespace_integration.test.mjs',
  'tests/session_namespace_tabs.test.mjs',
  'tests/session_panel.test.mjs',
  // 纯函数 + 注入存储：不碰真 localStorage。
  'tests/session_read_state.test.mjs',
  'tests/settings_controller.test.mjs',
  'tests/settings_navigation_integration.test.mjs',
  'tests/settings_panel.test.mjs',
  'tests/settings_view.test.mjs',
  // 假 nativeBridge / 假 composer：只验接线层怎么回报「收下几个」，不碰真壳、不读真文件。
  'tests/share_files_batch_identity.test.mjs',
  'tests/share_files_tray_limit.test.mjs',
  // 假 DOM + 注入 api，不连网关、不读写真实存储。
  'tests/skill_picker.test.mjs',
  // 真 app.js + 假 fetch/WS，不连网关、不读真实会话。
  'tests/skill_send_integration.test.mjs',
  // 假 DOM + 注入 api，不连网关、不读真实配置。
  'tests/slash_commands.test.mjs',
  // 隔离 loopback 假服务 + 独立临时 profile + 随机调试端口的真 Edge 夹具：不开用户浏览器、
  // 不连主网关；找不到浏览器时打 SKIP 行退出 0。它是 scrollTop clamp 误判的唯一真实几何证据源。
  'tests/stream_scroll_layout.test.mjs',
  'tests/stream_state.test.mjs',
  'tests/stream_stats_timing.test.mjs',
  'tests/subagent_activity_fallback.test.mjs',
  'tests/subagent_avatar.test.mjs',
  'tests/subagent_bar.test.mjs',
  'tests/subagent_midstream_sync.test.mjs',
  'tests/subagent_sheet.test.mjs',
  'tests/subagent_transcript.test.mjs',
  'tests/subagent_view.test.mjs',
  'tests/tail_cache.test.mjs',
  'tests/tail_serve.test.mjs',
  'tests/tail_serve_gzip_reuse.test.mjs',
  'tests/tail_serve_stale_capture.test.mjs',
  'tests/theme.test.mjs',
  'tests/theme_tokens.test.mjs',
  'tests/thinking_bloom.test.mjs',
  'tests/thinking_refresh_after_switch.test.mjs',
  'tests/toast.test.mjs',
  'tests/tool_approval.test.mjs',
  'tests/turn_segment.test.mjs',
  'tests/turn_summary.test.mjs',
  'tests/upload_compression.test.mjs',
  'tests/url_guard.test.mjs',
  'tests/user_media_alignment.test.mjs',
  'tests/ux_chat_core.test.mjs',
  'tests/ux_features_ui.test.mjs',
  'tests/ux_gw_files.test.mjs',
  'tests/ux_home_pickers.test.mjs',
  'tests/version_mirror.test.mjs',
  'tests/web_bundle.test.mjs',
  'tests/workspace_roots_integration.test.mjs',
  'tests/workspace_safe_area.test.mjs',
  'tests/workspace_service.test.mjs',
  'tests/workspace_view.test.mjs',
  'tests/ws_ready_ui.test.mjs',
  'tests/ws_reconnect_generation.test.mjs',
  'tests/ws_status.test.mjs',
  'tests/xlsx_preview.test.mjs',
]);

// 未纳入审计门禁的 tests/*.test.mjs，逐个登记；reason 必须写清「为什么必须豁免」和「在哪个专项里跑」。
// 分组只是给人看的，条目按分组排、不参与 `.sort()` 校验；ALLOWLIST 才要求排序。
// 理由依据：真实子进程/端口、浏览器、PowerShell/JDK 或嵌套 runner，不能由离线夹具替代。
const EXEMPTIONS = Object.freeze([
  // 嵌套聚合 runner：会把全量再跑一遍。实测进门禁等于把门禁变成全量，与「快速固定子集」的定位冲突，
  // 所以这两条永久留在豁免里（理由从「没有环境」换成了实测耗时，见 docs/进度.md 2026-11-10）。
  { file: 'tests/run_all_contract.test.mjs', reason: '实测会嵌套启动 scripts/run-all-tests.mjs 全量（约 500s）；专项任务：test-runner contract validation' },
  { file: 'tests/run_all_timeout.test.mjs', reason: '实测会嵌套全量 runner 并等待超时与进程树终止（数分钟）；专项任务：test-runner timeout/process-tree validation' },
]);

// 子进程只拿到这几个键。注意两个大小写变体都要带上：Windows 的 process.env 不区分大小写，
// 但用对象重建时只会留下实际写过的那一个键名。
// PATHEXT 不能少：PowerShell 的 Get-Command 靠它把 PATH 里的名字解析成 .exe——autostart.ps1 找 pwsh、
// tunnel.ps1 找 ssh 都走这条路。裁剪掉它，子进程会以为机器上没装 PowerShell / OpenSSH，
// 于是这两条用例在门禁里必红（实测：只有 PATH 没 PATHEXT 时 `Get-Command pwsh` 返回空）；
// 而真实用户环境永远有 PATHEXT，红的是裁剪出来的环境，不是代码。
const ENV_KEYS = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'windir', 'ComSpec', 'TEMP', 'TMP', 'JAVA_HOME'];

const args = process.argv.slice(2);

/**
 * 解析命令行。只认四个开关；--shard 后必须跟 `i/n`（i 从 1 开始）。
 * 分开写是因为 --list / --manifest 是给别的工具读的机器接口，一定要和以前逐字节一致。
 *
 * @param {string[]} argv
 * @returns {{ list: boolean, manifest: boolean, shardIndex: number, shardCount: number }}
 */
function parseArgs(argv) {
  const opts = { list: false, manifest: false, shardIndex: 1, shardCount: 1 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--list') {
      opts.list = true;
    } else if (arg === '--manifest') {
      opts.manifest = true;
    } else if (arg === '--shard') {
      const raw = argv[i + 1];
      i += 1;
      const m = typeof raw === 'string' ? raw.match(/^(\d+)\/(\d+)$/) : null;
      if (!m) {
        console.error('usage: --shard i/n（i 从 1 开始，n ≥ 1）');
        process.exit(2);
      }
      opts.shardIndex = Number(m[1]);
      opts.shardCount = Number(m[2]);
      if (opts.shardCount < 1 || opts.shardIndex < 1 || opts.shardIndex > opts.shardCount) {
        console.error(`usage: --shard ${raw} 越界（应满足 1 ≤ i ≤ n）`);
        process.exit(2);
      }
    } else {
      console.error(`usage: 未知参数 ${arg}`);
      process.exit(2);
    }
  }
  return opts;
}

const opts = parseArgs(args);

if (opts.list) {
  for (const file of ALLOWLIST) console.log(file);
  console.log(`count=${ALLOWLIST.length}`);
  process.exit(0);
}
if (opts.manifest) {
  // 只读出口：给 tests/audit_manifest_sync.test.mjs 用，不跑任何测试。
  console.log(JSON.stringify({
    allowlist: [...ALLOWLIST],
    exemptions: EXEMPTIONS.map((entry) => ({ ...entry })),
    allowlistCount: ALLOWLIST.length,
    exemptionsCount: EXEMPTIONS.length,
  }, null, 2));
  process.exit(0);
}

/**
 * 本片要跑的入口：按下标取模（`idx % n === i - 1`）而不是切连续段。
 * 清单是按文件名字典序排的，连续切会把耗时长的用例全撞在一片；取模至少把长短错开。
 */
const SELECTED = opts.shardCount === 1
  ? [...ALLOWLIST]
  : ALLOWLIST.filter((_, idx) => idx % opts.shardCount === opts.shardIndex - 1);

const env = {};
for (const key of ENV_KEYS) {
  if (process.env[key] !== undefined) env[key] = process.env[key];
}

const artifacts = path.join(ROOT, 'tests', 'artifacts');
fs.mkdirSync(artifacts, { recursive: true });
const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const logDir = fs.mkdtempSync(path.join(artifacts, `audit-final-logs-${stamp}-`));
const results = [];
const counts = { PASS: 0, FAIL: 0, TIMEOUT: 0, ERROR: 0 };
console.log(`logDir=${logDir}`);
if (opts.shardCount > 1) {
  console.log(`shard=${opts.shardIndex}/${opts.shardCount} files=${SELECTED.length}/${ALLOWLIST.length}`);
}

for (const file of SELECTED) {
  const startedAt = Date.now();
  const run = spawnSync(process.execPath, [path.join(ROOT, file)], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: 20 * 1024 * 1024,
  });
  const elapsedMs = Date.now() - startedAt;

  let status;
  let error = null;
  if (run.error?.code === 'ETIMEDOUT') {
    status = 'TIMEOUT';
    error = `timeout after ${TIMEOUT_MS}ms`;
  } else if (run.error) {
    status = 'ERROR';
    error = run.error.message;
  } else if (run.status === 0) {
    status = 'PASS';
  } else {
    status = 'FAIL';
    error = run.signal ? `signal ${run.signal}` : `exit code ${run.status}`;
  }

  const log = path.join(logDir, `${path.basename(file)}.log`);
  fs.writeFileSync(
    log,
    [
      `file: ${file}`,
      `command: ${process.execPath} ${path.join(ROOT, file)}`,
      `cwd: ${ROOT}`,
      `timeoutMs: ${TIMEOUT_MS}`,
      `status: ${status}`,
      `exitCode: ${run.status}`,
      `signal: ${run.signal ?? ''}`,
      `elapsedMs: ${elapsedMs}`,
      `error: ${error ?? ''}`,
      '',
      '--- stdout ---',
      run.stdout ?? '',
      '',
      '--- stderr ---',
      run.stderr ?? '',
      '',
    ].join('\n'),
    'utf8',
  );

  const result = { file, status, exitCode: run.status, error, elapsedMs, log };
  results.push(result);
  counts[status] += 1;
  console.log(`${status} ${file} (${elapsedMs}ms)`);
}

const summary = {
  root: ROOT,
  logDir,
  timeoutMs: TIMEOUT_MS,
  allowlistCount: ALLOWLIST.length,
  shard: { index: opts.shardIndex, count: opts.shardCount },
  executedCount: results.length,
  counts,
  results,
};
fs.writeFileSync(path.join(logDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
console.log(`summary=${path.join(logDir, 'summary.json')}`);
console.log(`PASS=${counts.PASS} FAIL=${counts.FAIL} TIMEOUT=${counts.TIMEOUT} ERROR=${counts.ERROR}`);
if (opts.shardCount > 1) console.log(`shard=${opts.shardIndex}/${opts.shardCount}`);
if (counts.PASS !== results.length) process.exitCode = 1;
