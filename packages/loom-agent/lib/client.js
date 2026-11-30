window.__ModuleLoader__.load({
	id: "loom-agent",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");

		/**
		 * loom-agent 的设置卡片。
		 *
		 * 手写成 __ModuleLoader__ 的工厂格式，不带构建链：
		 *   - 只 require react，不依赖 ui-primitives，样式全用 inline style
		 *   - 每个字段都是受控输入：编辑时留在本地 draft，**失焦才写穿**
		 *   - 中文文案写死在组件里，不接 locale 字典（少一个依赖面）
		 *
		 * 为什么失焦才写：scope.set 每次都走一遍 revision 栅栏 + Host 校验 + 持久化，
		 * 输入一个 URL 会触发二十几次写。本地 draft 把「打字」和「提交」分开。
		 */

		/** 命名空间名，必须与 loader entry 的 id 完全一致。 */
		const NS = "loom-agent";

		/**
		 * 卡片可编辑的字段。顺序即渲染顺序。
		 * type 决定控件和值转换：boolean=勾选，list=逗号分隔，number=数字，其余=文本。
		 */
		/**
		 * 设置页分节样式：
		 *   · 顶部一排 tab（`[data-lm-tabs]`），一屏只显示一组
		 *   · 每组内部用 `[data-lm-h]` 小标题分段
		 *   · 说明文字统一 `[data-lm-note]`（11px、次要色），不跟标签抢注意力
		 * 全部挂 `lm-` 前缀，避免跟宿主或其他插件的选择器打架。
		 */
		const CSS = `
[data-lm-page]{display:flex;flex-direction:column;gap:16px;padding:2px 2px 10px;max-width:660px;}
[data-lm-tabs]{display:flex;gap:4px;padding:4px;border-radius:10px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));}
[data-lm-tab]{flex:1;min-width:0;cursor:pointer;font:inherit;font-size:13px;padding:7px 10px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary,inherit);}
[data-lm-tab]:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1));}
[data-lm-tab][aria-selected=true]{background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.18));color:var(--dsw-alias-label-primary,inherit);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.12);}
[data-lm-sec]{display:flex;flex-direction:column;gap:8px;}
[data-lm-h]{font-size:11px;font-weight:600;letter-spacing:.04em;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-lm-note]{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-lm-chip]{cursor:pointer;white-space:nowrap;font:inherit;font-size:12px;padding:3px 10px;border-radius:999px;border:1px solid var(--dsw-alias-bg-layer-3,rgba(127,127,127,.22));background:transparent;color:var(--dsw-alias-label-secondary,inherit);}
[data-lm-chip]:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1));}
[data-lm-chip][aria-selected=true]{color:var(--dsw-alias-label-primary,inherit);border-color:var(--dsw-alias-brand-primary,rgba(76,141,255,.6));background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4c8dff) 16%,transparent);}
[data-lm-kv]{font-size:11px;line-height:18px;color:var(--dsw-alias-label-tertiary,#9aa0a6);word-break:break-all;}
[data-lm-badge]{font-size:11px;padding:2px 7px;border-radius:6px;background:var(--dsw-alias-bg-layer-4,rgba(128,128,128,.14));color:var(--dsw-alias-label-secondary,#c9ccd1);}
`;

		/** 组定义：一屏一组，顺序就是 tab 顺序。 */
		const GROUPS = [
			["account", "账号"],
			["bind", "绑定"],
			["reply", "回话"],
			["chars", "角色"],
			["space", "空间"],
			["adv", "高级"],
		];

		const FIELDS = [
            { key: "spaceWrites", group: "space", label: "允许操作空间", type: "boolean",
              hint: "仅允许 DSH 操作者主动要求发动态、点赞和评论。" },
            { key: "spaceGuidance", group: "space", label: "空间规则", type: "text",
              hint: "通过 loom_space 的 rules 动作读取，发布默认好友可见。" },
			{
				key: "enabled",
				group: "reply",
				label: "自动回话",
				type: "boolean",
				hint: "关掉时仍然连接并维护健康度，只是不驱动 agent",
			},
			{
				key: "allow",
				group: "reply",
				label: "允许触发的人",
				type: "list",
				hint: "公开短码（alias），逗号分隔。空 = 谁都不行",
				placeholder: "a001, a003",
			},
			{
				key: "personaPrompt",
				group: "reply",
				label: "回话人格",
				type: "text",
				hint: "同一 Loom 账号的私聊与群聊共用。留空时仅从唯一的私聊绑定工作区读取 AGENTS.md。",
				placeholder: "例如：说话简洁，偶尔用比喻，不用 emoji",
			},
			{
				key: "charactersEnabled",
				group: "chars",
				label: "启用角色包",
				type: "boolean",
				hint: "按 Loom 绑定选角色。关掉后完全回到上面的「回话人格」，已有聊天不受影响。",
			},
			{
				key: "characterMemoryMaxChars",
				group: "chars",
				label: "每轮注入的记忆字数",
				type: "number",
				hint: "200–6000。只影响注入提示词的那部分；完整往来另有追加档案，不注入。",
				placeholder: "1200",
			},
			{
				key: "agentPreset",
				group: "reply",
				label: "账号共用 DSH 预设",
				type: "text",
				hint: "填写跑通私聊所用的预设 ID。选择已有 DSH 会话时，该会话必须使用相同预设。",
			},
			{
				key: "groupReply",
				group: "reply",
				label: "群聊怎么回",
				type: "text",
				hint: "mention = 只在 @ 我 时回 / all = 每条都回 / off = 群里不回",
				placeholder: "mention",
			},
			{
				key: "markRead",
				group: "reply",
				label: "收到即标记已读",
				type: "boolean",
				hint: "关掉后未读数会攒着",
			},
			{
				key: "baseUrl",
				group: "account",
				label: "服务端地址",
				type: "text",
				hint: "Loom 的地址，带端口",
				placeholder: "http://127.0.0.1:18080",
			},
			{
				key: "key",
				group: "account",
				label: "访问密钥",
				type: "secret",
				hint: "为 Agent 单独发放密钥。修改后重启 DSH 重新连接。",
				placeholder: "<Loom 访问密钥>",
			},
			{
				key: "deviceUuid",
				group: "account",
				label: "设备槽位名",
				type: "text",
				hint: "登录时报的槽位；服务端生成的真实 device_id 以登录响应为准",
				placeholder: "dsh-agent-001",
			},
			{
				key: "deviceFp",
				group: "account",
				label: "设备指纹",
				type: "text",
				hint: "改它等于换设备，会被服务端绑定锁拦住（除非服务端解绑）",
				placeholder: "dsh-agent-hw",
			},
			{
				key: "deviceName",
				group: "account",
				label: "设备显示名",
				type: "text",
				hint: "只影响服务端记录里的可读性",
				placeholder: "DSH Agent",
			},
			{
				key: "deviceClass",
				group: "account",
				label: "登录格子",
				type: "text",
				hint: "agent / linux / windows …。服务端每类只容一个在线登录；报 linux 会和同机桌面端互相顶掉",
				placeholder: "agent",
			},
			{
				key: "platform",
				group: "account",
				label: "平台标识",
				type: "text",
				hint: "仅记录，不参与逻辑",
				placeholder: "linux",
			},
			{
				key: "waitSeconds",
				group: "reply",
				label: "等待后续消息（秒）",
				type: "number",
				hint: "同一人连续输入时，静默这么久再合成一轮。0 = 立即处理，范围 0–10",
				placeholder: "3",
			},
			{
				key: "waitMaxSeconds",
				group: "reply",
				label: "连续输入最长等待（秒）",
				type: "number",
				hint: "从第一条起最多等这么久，之后强制成批。默认 15",
				placeholder: "15",
			},
			{
				key: "waitMaxUnlimited",
				group: "reply",
				label: "不设单批最长等待",
				type: "boolean",
				hint: "开启后只受条数与体积限额约束",
			},
			{
				key: "maxBatchMessages",
				group: "reply",
				label: "单批最多条数",
				type: "number",
				hint: "达到即提交当前批次，默认 8",
				placeholder: "8",
			},
			{
				key: "maxBatchChars",
				group: "reply",
				label: "单批最多字数",
				type: "number",
				hint: "合并后的字数达到即提交，默认 2000",
				placeholder: "2000",
			},
			{
				key: "maxQueue",
				group: "reply",
				label: "单会话排队上限",
				type: "number",
				hint: "超了直接回「忙」",
				placeholder: "4",
			},
			{
				key: "maxReplyChars",
				group: "reply",
				label: "回复截断字数",
				type: "number",
				hint: "服务端上限 5000",
				placeholder: "3500",
			},
			{
				key: "idleRecycleMs",
				group: "adv",
				label: "空闲回收（毫秒）",
				type: "number",
				hint: "多久没消息就拆掉这一路的 agent，默认 1800000（30 分钟）",
				placeholder: "1800000",
			},
			{
				key: "replyPrefix",
				group: "reply",
				label: "回复前缀",
				type: "text",
				hint: "每条回复前加的字，留空表示不加",
				placeholder: "（留空）",
			},
		];

		/** 把界面上的原始字符串还原成字段该有的类型；返回 undefined 表示这次不该提交。 */
		function coerce(field, raw) {
			if (field.type === "boolean") {
				// 勾选框给的是真布尔；草稿里也可能是字符串 "true"/"false"
				if (typeof raw === "boolean") return raw;
				return String(raw) === "true";
			}
			if (field.type === "number") {
				if (String(raw).trim() === "") return undefined;
				const n = Number(raw);
				return Number.isFinite(n) ? n : undefined;
			}
			if (field.type === "list") {
				return String(raw)
					.split(",")
					.map((s) => s.trim().replace(/^@/, ""))
					.filter(Boolean);
			}
			return String(raw);
		}

		/** 已保存的值渲染成输入框里的文本。 */
		function display(field, value) {
			if (field.type === "boolean") return Boolean(value);
			if (field.type === "list") return Array.isArray(value) ? value.join(", ") : "";
			if (value === undefined || value === null) return "";
			return String(value);
		}

		/** 值是否与已保存的一致 —— 不一致才值得走一次写。 */
		function same(field, a, b) {
			if (field.type === "list") {
				const norm = (v) => (Array.isArray(v) ? v.join("\u0000") : String(v ?? ""));
				return norm(a) === norm(b);
			}
			return String(a ?? "") === String(b ?? "");
		}

		/** 一个字段一块：标签 / 控件 / 提示 / 恢复默认。 */
		function Row(props) {
			const { field, raw, dirty, saving, saved, error, disabled, onChange, onCommit, onReset } = props;
			const id = "loom-agent-" + field.key;
			const inputStyle = {
				width: "100%",
				boxSizing: "border-box",
				padding: "7px 9px",
				borderRadius: 6,
				border: "1px solid " + (dirty ? "rgba(255,176,32,0.85)" : "rgba(127,127,127,0.35)"),
				background: "transparent",
				color: "inherit",
				font: "inherit",
				outline: "none",
			};

			let control = null;
			if (field.type === "boolean") {
				control = react.createElement("input", {
					id,
					type: "checkbox",
					disabled,
					checked: Boolean(raw),
					// 勾选没有 blur 语义：一改就是一次完整决定，直接提交
					onChange: (e) => { onChange(field, e.target.checked); onCommit(field, e.target.checked); },
					style: { width: 16, height: 16, accentColor: "currentColor" },
				});
			} else {
				control = react.createElement("input", {
					id,
					type: field.type === "number" ? "number" : field.type === "secret" ? "password" : "text",
					value: raw === undefined ? "" : String(raw),
					disabled,
					placeholder: field.placeholder || "",
					list: field.key === "agentPreset" ? "loom-agent-presets" : undefined,
					spellCheck: false,
					autoComplete: "off",
					style: inputStyle,
					onChange: (e) => { onChange(field, e.target.value); },
					// 失焦提交：点别处、Tab 走、点保存都不用按
					onBlur: () => { onCommit(field, raw); },
					onKeyDown: (e) => {
						if (e.key === "Enter") { e.preventDefault(); onCommit(field, raw); e.target.blur(); }
						if (e.key === "Escape") { e.preventDefault(); onReset(field, true); }
					},
				});
			}

			return react.createElement(
				"div",
				{ style: { display: "grid", gap: 5, padding: "11px 0", borderBottom: "1px solid rgba(127,127,127,0.14)" } },
				react.createElement(
					"div",
					{ style: { display: "flex", alignItems: "center", gap: 8, minHeight: 20 } },
					react.createElement("label", { htmlFor: id, style: { fontSize: 13, fontWeight: 600 } }, field.label),
					field.type === "boolean" ? control : null,
					react.createElement("span", { style: { flex: 1 } }),
					dirty
						? react.createElement("span", { style: { fontSize: 11, opacity: 0.85, color: "rgba(255,176,32,0.95)" } }, "未保存（失焦即存）")
						: null,
					saving
						? react.createElement("span", { style: { fontSize: 11, opacity: 0.6 } }, "保存中…")
						: null,
					saved
						? react.createElement("span", { style: { fontSize: 11, opacity: 0.6 } }, "已保存")
						: null,
					error
						? react.createElement("span", { style: { fontSize: 11, color: "rgba(255,96,96,0.95)" } }, error)
						: null,
					react.createElement(
						"button",
						{
							type: "button",
							disabled,
							onClick: () => { onReset(field, false); },
							title: "恢复默认（清掉这一项的用户覆盖）",
							style: {
								font: "inherit",
								fontSize: 11,
								padding: "2px 7px",
								borderRadius: 5,
								border: "1px solid rgba(127,127,127,0.35)",
								background: "transparent",
								color: "inherit",
								opacity: disabled ? 0.4 : 0.75,
								cursor: disabled ? "default" : "pointer",
							},
						},
						"默认",
					),
				),
				field.type === "boolean" ? null : control,
				field.hint
					? react.createElement("div", { style: { fontSize: 11.5, opacity: 0.6, lineHeight: 1.5 } }, field.hint)
					: null,
			);
		}


		/**
		 * 会话绑定面板。
		 *
		 * 浏览器调不到 host 的 tool，所以走 loom-agent 自己挂的几个 HTTP 端点
		 * （/api/loom-agent/*，同源带 dsh 会话 cookie）。
		 *
		 * 这里做的事：把某一路 Loom 会话接到某个已持久化的 DSH 会话上，
		 * 之后这一路每条消息都通过 agents.resume 进那个会话的上下文。
		 */
		function BindingsPanel() {
			const [state, setState] = react.useState(null);
			const [sessions, setSessions] = react.useState([]);
			const [workspaces, setWorkspaces] = react.useState([]);
			const [groups, setGroups] = react.useState([]);
			const [alias, setAlias] = react.useState("");
			const [cdi, setCid] = react.useState("");
			const [workspace, setWorkspace] = react.useState("");
			const [session, setSession] = react.useState("");
			const [busy, setBusy] = react.useState(false);
			const [msg, setMsg] = react.useState("");
			const [msgKind, setMsgKind] = react.useState("ok");
			const [showSessions, setShowSessions] = react.useState(false);

			const readBindingResponse = async (response) => {
				try {
					const value = await response.json();
					if (value && typeof value === "object") return value;
				} catch { /* Host 可能返回空响应或纯文本。 */ }
				return {
					ok: false,
					error: response.status === 401 || response.status === 403
						? "DSH 登录已过期或当前地址未获授权，请重新打开 DSH 页面"
						: `DSH 未返回有效响应（HTTP ${response.status}）`,
				};
			};

			const load = async () => {
				try {
					const [a, b, c, g] = await Promise.all([
						fetch("/api/loom-agent/state", { credentials: "same-origin" }).then((r) => r.json()).catch(() => null),
						fetch("/api/loom-agent/sessions", { credentials: "same-origin" }).then((r) => r.json()).catch(() => null),
						fetch("/api/loom-agent/workspaces", { credentials: "same-origin" }).then((r) => r.json()).catch(() => null),
						fetch("/api/loom-agent/groups", { credentials: "same-origin" }).then(readBindingResponse).catch(() => null),
					]);
					if (a && a.ok) setState(a);
					if (b?.ok && Array.isArray(b.sessions)) {
						setSessions(b.sessions.filter((s) => typeof s?.sessionId === "string"));
					}
					if (c?.ok && Array.isArray(c.workspaces)) {
						setWorkspaces(c.workspaces.filter((w) => typeof w?.path === "string"));
					}
					if (g?.ok && Array.isArray(g.groups)) {
						setGroups(g.groups.filter((group) => typeof group?.cid === "string"));
					}
				} catch {
					/* 页面离线时不吵 */
				}
			};

			react.useEffect(() => { void load(); }, []);

			const report = (ok, text) => { setMsgKind(ok ? "ok" : "err"); setMsg(text); };

			const bind = async () => {
				if (busy) return;
				if (!workspace.trim()) { report(false, "先填一个工作区目录"); return; }
				if (!alias && !cdi) { report(false, "填对方短码或会话 id"); return; }
				setBusy(true);
				try {
					const r = await fetch("/api/loom-agent/bind", {
						method: "POST",
						credentials: "same-origin",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ alias: alias, cid: cdi, workspace, session }),
						signal: AbortSignal.timeout(20000),
					}).then(readBindingResponse);
					if (r.ok) {
						report(
							true,
							`已绑定 ${r.cid} → ${r.workspace}` +
								(r.sessionId ? `（${r.autoSession === false ? "固定" : "当前"} DSH 会话 ${r.sessionId}）` : "（第一条消息进来时在工作区新建会话）"),
						);
						setAlias("");
						setCid("");
						setSession("");
						await load();
					} else {
						report(false, r.error || "绑定失败");
					}
				} catch (e) {
					report(false, e && e.message ? e.message : String(e));
				} finally {
					setBusy(false);
				}
			};

			const unbind = async (cid) => {
				if (busy) return;
				setBusy(true);
				try {
					const r = await fetch("/api/loom-agent/unbind", {
						method: "POST",
						credentials: "same-origin",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ cid }),
						signal: AbortSignal.timeout(20000),
					}).then(readBindingResponse);
					if (r.ok) { report(true, `已解绑 ${cid}`); await load(); }
					else report(false, r.error || "解绑失败");
				} catch (e) {
					report(false, e && e.message ? e.message : String(e));
				} finally {
					setBusy(false);
				}
			};

			const [showKey, setShowKey] = react.useState(false);
			const [fullKey, setFullKey] = react.useState("");
			const [keyErr, setKeyErr] = react.useState("");

			const revealKey = async () => {
				if (showKey) { setShowKey(false); return; }
				try {
					const r = await fetch("/api/loom-agent/secret", { credentials: "same-origin" }).then((x) => x.json());
					if (r.ok) { setFullKey(r.key || ""); setShowKey(true); setKeyErr(""); }
					else setKeyErr(r.error || "读不到密钥");
				} catch (e) {
					setKeyErr(e && e.message ? e.message : "读不到密钥");
				}
			};

			const copy = async (text, what) => {
				try {
					if (navigator.clipboard && navigator.clipboard.writeText) {
						await navigator.clipboard.writeText(text);
					} else {
						const ta = document.createElement("textarea");
						ta.value = text;
						document.body.appendChild(ta);
						ta.select();
						document.execCommand("copy");
						document.body.removeChild(ta);
					}
					report(true, `${what}已复制`);
				} catch {
					report(false, "复制失败，手动选中吧");
				}
			};

			const bindings = (state && state.bindings) || {};
			const entries = Object.keys(bindings);
			const lanes = Array.isArray(state?.lanes) ? state.lanes.filter(Boolean) : [];
			const charList = Array.isArray(state?.characters?.list) ? state.characters.list : [];
			const charEnabled = Boolean(state?.characters?.enabled);
			/** 给某一路选角色（空 = 回到 personaPrompt）。切换会被插件拒绝在「正在回话 / 有未发回复」时。 */
			const assignChar = async (cid, characterId) => {
				if (busy) return;
				setBusy(true);
				try {
					const r = await fetch("/api/loom-agent/characters", {
						method: "POST",
						credentials: "same-origin",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ action: "assign", cid, character: characterId }),
						signal: AbortSignal.timeout(20000),
					}).then(readBindingResponse);
					if (r.ok) {
						report(true, r.character
							? `已给 ${cid} 选角色 ${r.character}` + (r.willCreateSession ? "（下一条消息在绑定工作区新建会话）" : "")
							: `已关闭 ${cid} 的角色，回到回话人格`);
						await load();
					} else report(false, r.error || "选角色失败");
				} catch (e) {
					report(false, e && e.message ? e.message : String(e));
				} finally {
					setBusy(false);
				}
			};
			const bindingLabel = (cid) => {
				const label = state?.bindingsText?.[cid];
				if (typeof label === "string" && label) return label;
				const binding = bindings[cid];
				if (typeof binding === "string") return binding;
				const workspace = typeof binding?.workspace === "string" ? binding.workspace : "";
				const sessionId = typeof binding?.sessionId === "string" ? binding.sessionId : "";
				return [workspace, sessionId].filter(Boolean).join(" · ") || "已绑定";
			};
			const inputStyle = {
				padding: "7px 9px",
				borderRadius: 6,
				border: "1px solid rgba(127,127,127,0.35)",
				background: "transparent",
				color: "inherit",
				font: "inherit",
				boxSizing: "border-box",
			};
			const btn = (label, onPress, disabled) => react.createElement(
				"button",
				{
					type: "button",
					onClick: onPress,
					disabled: disabled || busy,
					style: {
						font: "inherit",
						fontSize: 12,
						padding: "6px 11px",
						borderRadius: 6,
						border: "1px solid rgba(127,127,127,0.4)",
						background: "transparent",
						color: "inherit",
						cursor: disabled || busy ? "default" : "pointer",
						opacity: disabled || busy ? 0.5 : 1,
					},
				},
				label,
			);

			/** 会话的可读标签：优先标题，没有就退回 uuid 片段。 */
			const label = (s, width) => {
				const raw = typeof s.title === "string" ? s.title.trim() : "";
				const head = raw !== '' ? (raw.length > width ? raw.slice(0, width) + "…" : raw) : s.sessionId.slice(8, 8 + width);
				return `${head} · ${s.cwd}${s.cwdExists ? "" : " · 目录已不在"}`;
			};

			const sessionOptions = [
				react.createElement("option", { key: "", value: "" }, sessions.length ? "选一个 DSH 会话…" : "（没有可绑定的会话）"),
				...sessions.map((s) =>
					react.createElement(
						"option",
						{ key: s.sessionId, value: s.sessionId },
						label(s, 24),
					),
				),
			];

			const identity = react.createElement(
				"div",
				{ style: { display: "grid", gap: 4, padding: "8px 10px", borderRadius: 8, border: "1px solid rgba(127,127,127,0.22)", background: "rgba(127,127,127,0.06)" } },
				react.createElement(
					"div",
					{ style: { display: "flex", alignItems: "baseline", gap: 10, flexWrap: "wrap" } },
					react.createElement("span", { style: { fontSize: 11, opacity: 0.6 } }, "短码"),
					react.createElement(
						"span",
						{
							style: { fontSize: 16, fontWeight: 700, letterSpacing: 1, cursor: "pointer" },
							title: "点一下复制",
							onClick: () => { if (state?.myAlias) void copy(state.myAlias, "短码"); },
						},
						(state && state.myAlias) || "…",
					),
					react.createElement("span", { style: { fontSize: 11, opacity: 0.5 } }, "·"),
					react.createElement("span", { style: { fontSize: 11, opacity: 0.6 } }, "UID"),
					react.createElement("span", { style: { fontSize: 12 } }, state ? String(state.myUid ?? "-") : "-"),
					react.createElement("span", { style: { fontSize: 11, opacity: 0.45 } }, "（别人靠短码找你，显示名不参与寻址）"),
				),
				react.createElement(
					"div",
					{ style: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 11 } },
					react.createElement("span", { style: { opacity: 0.6 } }, "密钥"),
					react.createElement(
						"span",
						{
							style: { fontFamily: "ui-monospace, monospace", opacity: 0.9, wordBreak: "break-all" },
						},
						!state
							? "…"
							: !state.keyPresent
								? "未配置"
								: showKey ? fullKey : state.keyMasked,
					),
					react.createElement(
						"button",
						{
							type: "button",
							onClick: revealKey,
							style: { font: "inherit", fontSize: 10.5, padding: "1px 7px", borderRadius: 4, border: "1px solid rgba(127,127,127,0.35)", background: "transparent", color: "inherit", cursor: "pointer", opacity: 0.75 },
						},
						showKey ? "隐藏" : "显示",
					),
					showKey && fullKey
						? react.createElement(
							"button",
							{
								type: "button",
								onClick: () => copy(fullKey, "密钥"),
								style: { font: "inherit", fontSize: 10.5, padding: "1px 7px", borderRadius: 4, border: "1px solid rgba(127,127,127,0.35)", background: "transparent", color: "inherit", cursor: "pointer", opacity: 0.75 },
							},
							"复制",
						)
						: null,
					keyErr ? react.createElement("span", { style: { color: "rgba(255,96,96,0.95)" } }, keyErr) : null,
				),
				state && state.deviceId
					? react.createElement(
						"div",
						{ style: { fontSize: 10.5, opacity: 0.45, fontFamily: "ui-monospace, monospace" } },
						`device ${state.deviceId} · 槽位 ${state.deviceUuid || "-"}`,
					)
					: null,
			);

			return react.createElement(
				"div",
				{ style: { display: "flex", flexDirection: "column", gap: 10 } },
				identity,
				react.createElement(
					"div",
					{ style: { display: "flex", alignItems: "baseline", gap: 8, justifyContent: "space-between", paddingTop: 12 } },
					react.createElement("div", { "data-lm-h": "", style: { fontSize: 11, fontWeight: 600 } }, "工作区绑定"),
					react.createElement(
						"div",
						{ style: { fontSize: 11, opacity: 0.6 } },
						state ? (state.connected ? `在线 · ${state.myAlias || ""}` : "离线") : "读取中…",
					),
				),
				react.createElement(
					"div",
					{ "data-lm-h": "" },
					"绑到哪个工作区",
				),
				react.createElement("div", { "data-lm-note": "" },
					"填一个项目目录。以后这个 Loom 会话的消息都进那个项目 —— 接着它最新的会话聊，" +
					"那儿还没有会话就在它里面新建一条。绑目录而不是绑某一条会话：会话会老，目录不会。",
				),
				react.createElement(
					"div",
					{ style: { display: "grid", gap: 6, gridTemplateColumns: "minmax(120px,1fr) minmax(0,2fr)", alignItems: "center" } },
					react.createElement("input", {
						style: inputStyle,
						value: alias,
						placeholder: "私聊或群短码，也可填会话 ID",
						onChange: (e) => { setAlias(e.target.value); setCid(""); },
					}),
					react.createElement("input", {
						style: { ...inputStyle, minWidth: 0, fontFamily: "ui-monospace, monospace" },
						value: workspace,
						placeholder: "/home/you/project（或 ~/project）",
						list: "loom-agent-workspaces",
						onChange: (e) => { setWorkspace(e.target.value); setSession(""); },
					}),
					react.createElement(
						"datalist",
						{ id: "loom-agent-workspaces" },
						workspaces.map((w) =>
							react.createElement("option", { key: w.path, value: w.path },
								`${w.path}${w.sessions ? " · " + w.sessions + " 条会话" : ""}`),
						),
					),
				),
				groups.length
					? react.createElement(
						"select",
						{
							style: inputStyle, value: cdi, disabled: busy, "aria-label": "选择 Agent 已加入的群",
						onChange: (e) => { setCid(e.target.value); setAlias(""); },
						},
						react.createElement("option", { value: "" }, "选择 Agent 已加入的群"),
						...groups.map((group) => react.createElement("option", { key: group.cid, value: group.cid },
							`${group.name || group.cid} · ${group.cid}`)),
					)
					: null,
				react.createElement(
					"div",
					{ style: { display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" } },
					btn("绑定", bind),
					session
						? react.createElement("span", { "data-lm-badge": "" }, `钉在 ${session.slice(0, 18)}…`)
						: react.createElement("span", { "data-lm-note": "" }, "没钉会话 ⇒ 自动接这个工作区里最新的一条"),
				),
				workspaces.length > 0
					? react.createElement(
						"div",
						{ style: { display: "flex", gap: 6, flexWrap: "wrap", paddingTop: 2 } },
						workspaces.slice(0, 8).map((w) =>
							react.createElement(
								"button",
								{
									key: w.path,
									type: "button",
									"data-lm-chip": "",
									"aria-selected": workspace === w.path ? "true" : "false",
									title: `${w.sessions} 条会话${w.exists === false ? " · 目录已不在" : ""}`,
									onClick: () => { setWorkspace(w.path); setSession(""); },
								},
								w.path.split("/").filter(Boolean).slice(-2).join("/") || w.path,
							),
						),
					)
					: null,
				react.createElement(
					"div",
					{ style: { display: "flex", gap: 6, alignItems: "center", paddingTop: 6, flexWrap: "wrap" } },
					btn(showSessions ? "收起 DSH 会话列表" : "选择 DSH 会话", () => {
						if (showSessions) { setShowSessions(false); return; }
						void load(); setShowSessions(true);
					}),
					session ? btn("改为跟随工作区", () => setSession("")) : null,
					msg ? react.createElement(
						"span",
						{ style: { fontSize: 11.5, color: msgKind === "ok" ? "rgba(80,190,120,0.95)" : "rgba(255,96,96,0.95)" } },
						msg,
					) : null,
				),
				showSessions && sessions.length > 0
					? react.createElement(
						"div",
						{ style: { maxHeight: 150, overflow: "auto", marginTop: 6, fontSize: 11, lineHeight: 1.7, opacity: 0.75 } },
							sessions.filter((s) => s.cwdExists && typeof s.cwd === "string").map((s) =>
							react.createElement(
									"button",
								{
									key: s.sessionId,
										type: "button",
									style: { cursor: "pointer", padding: "1px 0" },
										onClick: () => { setWorkspace(s.cwd); setSession(s.sessionId); setShowSessions(false); },
									title: s.sessionId,
								},
								label(s, 30),
							),
						),
					)
					: null,
				entries.length === 0
					? react.createElement(
						"div",
						{ style: { fontSize: 11.5, opacity: 0.55, paddingTop: 8 } },
						"还没有绑定。下一轮消息会开一个临时会话（没有项目上下文）—— 想让它接着某个项目，上面填目录绑一下。",
					)
					: react.createElement(
						"div",
						{ style: { paddingTop: 8, display: "grid", gap: 4 } },
						entries.map((cid) => {
							const lane = lanes.find((l) => l.cid === cid);
							const binding = bindings[cid] && typeof bindings[cid] === "object" ? bindings[cid] : {};
							return react.createElement(
								"div",
								{ key: cid, style: { display: "flex", alignItems: "center", gap: 8, fontSize: 11.5, flexWrap: "wrap" } },
								react.createElement("span", { style: { fontWeight: 600 } }, cid),
								react.createElement("span", { style: { opacity: 0.55 } }, "→"),
								react.createElement(
									"span",
									{ style: { opacity: 0.85, wordBreak: "break-all", fontFamily: "ui-monospace, monospace" } },
									bindingLabel(cid),
								),
								lane && lane.bindFailed
									? react.createElement("span", { style: { color: "rgba(255,96,96,0.95)" } }, "接不上")
									: null,
								lane && !lane.bindFailed && lane.dshSession
									? react.createElement("span", { style: { color: "rgba(80,190,120,0.9)" } }, `已接上 ${String(lane.dshSession).slice(8, 20)}`)
									: null,
								charEnabled || binding.character
									? react.createElement(
										"span",
										{ style: { display: "inline-flex", alignItems: "center", gap: 4 } },
										react.createElement("span", { "data-lm-note": "" }, "角色"),
										react.createElement(
											"select",
											{
												value: binding.character || "",
												disabled: busy || !binding.workspace,
												title: binding.workspace ? "这一路用哪个角色（角色包在「角色」分组里管）" : "先绑工作区才能选角色",
												style: { ...inputStyle, padding: "3px 6px", fontSize: 11 },
												onChange: (e) => { void assignChar(cid, e.target.value); },
											},
											react.createElement("option", { value: "" }, "不选角色（沿用回话人格）"),
											...charList.map((c) => react.createElement("option", { key: c.id, value: c.id }, c.name)),
										),
									)
									: null,
								btn("解绑", () => unbind(cid)),
							);
						}),
					),
				state && state.lastError
					? react.createElement(
						"div",
						{ style: { fontSize: 11, color: "rgba(255,96,96,0.9)", paddingTop: 6, wordBreak: "break-all" } },
						state.lastError,
					)
					: null,
			);
		}


		/**
		 * 插件日志面板。
		 *
		 * 日志写在 ~/.dsh/loom-agent.log（host 侧 appendFileSync），
		 * 这里读 `/api/loom-agent/logs`。展开时自动每 3 秒拉一次，也能手动刷。
		 *
		 * 为什么要它：插件出问题的时候，dsh 把 stderr 收进自己的日志，
		 * 页面上什么都看不到 —— 只能靠这个。
		 */
		function LogPanel() {
			const [open, setOpen] = react.useState(false);
			const [auto, setAuto] = react.useState(true);
			const [lines, setLines] = react.useState([]);
			const [path, setPath] = react.useState("");
			const [loading, setLoading] = react.useState(false);
			const [err, setErr] = react.useState("");

			const load = async () => {
				setLoading(true);
				try {
					const r = await fetch("/api/loom-agent/logs?tail=150", { credentials: "same-origin" }).then((x) => x.json());
					if (r.ok) {
						setLines(r.lines || []);
						setPath(r.path || "");
						setErr("");
					} else {
						setErr(r.error || "读取失败");
					}
				} catch (e) {
					setErr(e && e.message ? e.message : "读取失败");
				} finally {
					setLoading(false);
				}
			};

			react.useEffect(() => {
				if (!open) return undefined;
				void load();
				return undefined;
			}, [open]);

			react.useEffect(() => {
				if (!open || !auto) return undefined;
				const timer = setInterval(() => { void load(); }, 3000);
				return () => clearInterval(timer);
			}, [open, auto]);

			const small = (label, onPress, active) => react.createElement(
				"button",
				{
					type: "button",
					onClick: onPress,
					style: {
						font: "inherit",
						fontSize: 11,
						padding: "3px 9px",
						borderRadius: 5,
						border: "1px solid rgba(127,127,127,0.35)",
						background: active ? "rgba(127,127,127,0.18)" : "transparent",
						color: "inherit",
						cursor: "pointer",
						opacity: active ? 1 : 0.7,
					},
				},
				label,
			);

			return react.createElement(
				"div",
				{ style: { paddingTop: 14, marginTop: 12, borderTop: "1px solid rgba(127,127,127,0.14)" } },
				react.createElement(
					"div",
					{ style: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" } },
					react.createElement(
						"div",
						{
							style: { fontSize: 13, fontWeight: 700, cursor: "pointer", display: "flex", alignItems: "center", gap: 5 },
							onClick: () => { setOpen((v) => !v); },
						},
						react.createElement("span", { style: { fontSize: 10, opacity: 0.6 } }, open ? "▾" : "▸"),
						"日志",
						loading ? react.createElement("span", { style: { fontSize: 10, opacity: 0.5 } }, "…") : null,
					),
					react.createElement("span", { style: { flex: 1 } }),
					small("刷新", () => { void load(); }),
					small(auto ? "自动 · 开" : "自动 · 关", () => { setAuto((v) => !v); }, auto),
				),
				open
					? react.createElement(
						"div",
						{ style: { paddingTop: 8 } },
						err
							? react.createElement("div", { style: { fontSize: 11.5, color: "rgba(255,96,96,0.95)" } }, err)
							: null,
						path
							? react.createElement("div", { style: { fontSize: 10.5, opacity: 0.45, paddingBottom: 4 } }, path)
							: null,
						lines.length === 0
							? react.createElement("div", { style: { fontSize: 11.5, opacity: 0.55 } }, "（还没有日志）")
							: react.createElement(
								"div",
								{
									style: {
										maxHeight: 240,
										overflow: "auto",
										fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
										fontSize: 10.5,
										lineHeight: 1.65,
										whiteSpace: "pre-wrap",
										wordBreak: "break-all",
										padding: "6px 8px",
										borderRadius: 6,
										border: "1px solid rgba(127,127,127,0.2)",
										background: "rgba(127,127,127,0.06)",
									},
								},
								lines.join("\n"),
							),
					)
					: null,
			);
		}

		/**
		 * 角色面板：角色包的增删改 + 每一路绑了谁 + 记忆的查看/编辑/清除。
		 *
		 * 为什么记忆要单独一块：角色包是「她是谁」（基本不变），记忆是「她记得什么」
		 * （每轮都在变）。混在一起编辑，改人格时很容易顺手把记忆写坏。
		 * 记忆的注入卡按「账号 + 角色 + 会话」隔离，所以这里必须先选会话再看记忆。
		 */
		function CharacterPanel() {
			const [list, setList] = react.useState([]);
			const [enabled, setEnabled] = react.useState(false);
			const [memoryMax, setMemoryMax] = react.useState(1200);
			const [assigned, setAssigned] = react.useState({});
			const [bindings, setBindings] = react.useState({});
			const [sel, setSel] = react.useState("");
			const [form, setForm] = react.useState({ name: "", tone: "", persona: "" });
			const [busy, setBusy] = react.useState(false);
			const [msg, setMsg] = react.useState("");
			const [msgKind, setMsgKind] = react.useState("ok");
			const [cid, setCid] = react.useState("");
			// 记忆面板里显式挑的角色。空 = 跟随这一路已选的角色。
			const [memChar, setMemChar] = react.useState("");
			const [mem, setMem] = react.useState(null);
			const [note, setNote] = react.useState("");
			const [entriesText, setEntriesText] = react.useState("");

			const inputStyle = {
				padding: "7px 9px",
				borderRadius: 6,
				border: "1px solid rgba(127,127,127,0.35)",
				background: "transparent",
				color: "inherit",
				font: "inherit",
				boxSizing: "border-box",
				width: "100%",
			};
			const report = (ok, text) => { setMsgKind(ok ? "ok" : "err"); setMsg(text); };

			const load = async () => {
				try {
					const [chars, state] = await Promise.all([
						fetch("/api/loom-agent/characters", { credentials: "same-origin" }).then((r) => r.json()).catch(() => null),
						fetch("/api/loom-agent/state", { credentials: "same-origin" }).then((r) => r.json()).catch(() => null),
					]);
					if (chars?.ok) {
						setList(Array.isArray(chars.characters) ? chars.characters : []);
						setEnabled(Boolean(chars.enabled));
						setMemoryMax(Number(chars.memoryMaxChars) || 1200);
						setAssigned(chars.assigned && typeof chars.assigned === "object" ? chars.assigned : {});
					}
					if (state?.ok && state.bindings && typeof state.bindings === "object") setBindings(state.bindings);
				} catch {
					/* 页面离线时不吵 */
				}
			};

			react.useEffect(() => { void load(); }, []);

			const openCharacter = async (id) => {
				setSel(id);
				setMem(null);
				if (!id) { setForm({ name: "", tone: "", persona: "" }); return; }
				try {
					const r = await fetch("/api/loom-agent/characters", {
						method: "POST",
						credentials: "same-origin",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ action: "get", id }),
						signal: AbortSignal.timeout(15000),
					}).then((x) => x.json());
					if (r?.ok && r.character) setForm({
						name: r.character.name || "",
						tone: r.character.tone || "",
						persona: r.character.persona || "",
					});
					else report(false, r?.error || "读不到角色");
				} catch (e) {
					report(false, e && e.message ? e.message : String(e));
				}
			};

			const post = async (body) => {
				const r = await fetch("/api/loom-agent/characters", {
					method: "POST",
					credentials: "same-origin",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(body),
					signal: AbortSignal.timeout(20000),
				}).then((x) => x.json()).catch((e) => ({ ok: false, error: e?.message || "请求失败" }));
				if (r?.ok) await load();
				return r || { ok: false, error: "请求失败" };
			};

			const saveCharacter = async () => {
				if (busy) return;
				if (!form.name.trim()) { report(false, "先填名字"); return; }
				if (!form.persona.trim()) { report(false, "先填核心人格"); return; }
				setBusy(true);
				try {
					const r = sel
						? await post({ action: "update", id: sel, name: form.name, tone: form.tone, persona: form.persona })
						: await post({ action: "create", name: form.name, tone: form.tone, persona: form.persona });
					if (r.ok) {
						report(true, sel ? "角色已保存" : `已新建角色 ${r.character?.name || form.name}`);
						if (!sel && r.character?.id) await openCharacter(r.character.id);
					} else report(false, r.error || "保存失败");
				} finally {
					setBusy(false);
				}
			};

			const removeCharacter = async () => {
				if (busy || !sel) return;
				if (!window.confirm(`删除角色「${form.name}」？记忆目录会移进 _deleted，不直接删。`)) return;
				setBusy(true);
				try {
					const r = await post({ action: "delete", id: sel });
					if (r.ok) {
						report(true, `已删除 ${sel}${(r.unassigned || []).length ? `，${r.unassigned.length} 个会话回到回话人格` : ""}`);
						setSel("");
						setForm({ name: "", tone: "", persona: "" });
					} else report(false, r.error || "删除失败");
				} finally {
					setBusy(false);
				}
			};

			const memoryChar = memChar || assigned[cid] || "";
			const loadMemory = async (targetCid, character) => {
				const id = String(targetCid ?? cid).trim();
				if (!id) { report(false, "先选一个已绑定的会话"); return; }
				const who = String(character ?? memoryChar).trim();
				if (!who) {
					report(false, "先挑一个角色：右边的「角色」下拉，或者去「绑定」页给这一路选角色");
					return;
				}
				try {
					const r = await fetch(
						`/api/loom-agent/characters/memory?cid=${encodeURIComponent(id)}&character=${encodeURIComponent(who)}`,
						{ credentials: "same-origin", signal: AbortSignal.timeout(15000) },
					).then((x) => x.json());
					if (r?.ok) {
						setMem(r);
						setEntriesText((r.entries || []).map((row) => row.note || [row.inbound && `对方：${row.inbound}`, row.outbound && `你：${row.outbound}`].filter(Boolean).join(" → ")).join("\n"));
						report(true, `读到 ${r.entries?.length || 0} 条注入记忆`);
					} else report(false, r?.error || "读不到记忆");
				} catch (e) {
					report(false, e && e.message ? e.message : String(e));
				}
			};

			const memoryAction = async (body) => {
				if (busy) return;
				setBusy(true);
				try {
					const r = await fetch("/api/loom-agent/characters/memory", {
						method: "POST",
						credentials: "same-origin",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ cid, character: memoryChar, ...body }),
						signal: AbortSignal.timeout(20000),
					}).then((x) => x.json()).catch((e) => ({ ok: false, error: e?.message || "请求失败" }));
					if (r?.ok) {
						if (body.action === "set-entries" || body.action === "pin" || body.action === "refilter") setMem(r);
						else await loadMemory();
						report(true, body.action === "clear"
							? "已清空注入记忆"
							: body.action === "pin"
								? (body.pinned === false ? "已取消置顶" : "已置顶（不会被闲聊挤掉）")
								: body.action === "refilter"
									? `已按新规则重筛：删掉 ${r.removed ?? 0} 条闲聊/提问`
									: "已保存");
						setNote("");
					} else report(false, r?.error || "操作失败");
				} finally {
					setBusy(false);
				}
			};

			/** 把记忆面板里挑的角色直接设为这一路的角色（切换规则由后端把关）。 */
			const assignHere = async () => {
				if (busy || !cid || !memoryChar) return;
				setBusy(true);
				try {
					const r = await post({ action: "assign", cid, character: memoryChar });
					if (r.ok) {
						report(true, `已给 ${cid} 选角色 ${memoryChar}` + (r.willCreateSession ? "（下一轮在绑定工作区新建会话）" : ""));
						await load();
						await loadMemory(cid, memoryChar);
					} else report(false, r.error || "选角色失败");
				} finally {
					setBusy(false);
				}
			};

			const btn = (label, onPress, disabled) => react.createElement(
				"button",
				{
					type: "button",
					onClick: onPress,
					disabled: disabled || busy,
					style: {
						font: "inherit",
						fontSize: 12,
						padding: "6px 11px",
						borderRadius: 6,
						border: "1px solid rgba(127,127,127,0.4)",
						background: "transparent",
						color: "inherit",
						cursor: disabled || busy ? "default" : "pointer",
						opacity: disabled || busy ? 0.5 : 1,
					},
				},
				label,
			);

			const bindCids = Object.keys(bindings).filter((key) => /^(c2c_|grp_)/.test(key));
			const memoryRows = mem && Array.isArray(mem.entries) ? mem.entries : [];

			return react.createElement(
				"div",
				{ style: { display: "flex", flexDirection: "column", gap: 14 } },
				react.createElement("div", { "data-lm-h": "" }, "角色包"),
				react.createElement("div", { "data-lm-note": "" },
					`角色 = 人格 + 语气 + 记忆。关掉「启用角色包」时一切都回到上面的回话人格，已有聊天照旧。`
					+ (enabled ? "" : "（现在是关闭的：下面选的角色不会生效。）"),
				),
				react.createElement(
					"div",
					{ style: { display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" } },
					btn("新建角色", () => { void openCharacter(""); }, false),
					...list.map((c) => react.createElement(
						"button",
						{
							key: c.id,
							type: "button",
							"data-lm-chip": "",
							"aria-selected": sel === c.id ? "true" : "false",
							title: `${c.id} · 人格 ${c.personaChars} 字`,
							onClick: () => { void openCharacter(c.id); },
						},
						c.name,
					)),
					list.length === 0 ? react.createElement("span", { "data-lm-note": "" }, "还没有角色") : null,
				),
				react.createElement(
					"div",
					{ style: { display: "grid", gap: 8 } },
					react.createElement("input", {
						style: inputStyle,
						value: form.name,
						placeholder: sel ? "角色名" : "角色名（新建）",
						onChange: (e) => setForm((f) => ({ ...f, name: e.target.value })),
					}),
					react.createElement("input", {
						style: inputStyle,
						value: form.tone,
						placeholder: "语气（可留空），例如：温和、简短、偶尔自嘲",
						onChange: (e) => setForm((f) => ({ ...f, tone: e.target.value })),
					}),
					react.createElement("textarea", {
						style: { ...inputStyle, minHeight: 120, resize: "vertical", lineHeight: 1.55 },
						value: form.persona,
						placeholder: "核心人格：她是谁、怎么说话、在意什么、不会做什么……",
						onChange: (e) => setForm((f) => ({ ...f, persona: e.target.value })),
					}),
					react.createElement(
						"div",
						{ style: { display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" } },
						btn(sel ? "保存角色" : "创建角色", () => { void saveCharacter(); }, !form.name.trim() || !form.persona.trim()),
						sel ? btn("删除角色", () => { void removeCharacter(); }) : null,
						react.createElement("span", { "data-lm-note": "" },
							`记忆每轮注入上限 ${memoryMax} 字；完整往来另有追加档案，不注入。`),
					),
				),
				react.createElement("div", { style: { height: 1, background: "rgba(127,127,127,0.18)", margin: "4px 0" } }),
				react.createElement("div", { "data-lm-h": "" }, "记忆（按 账号 · 角色 · 会话 隔离）"),
				react.createElement("div", { "data-lm-note": "" },
					"先挑一路已绑定的会话，再挑角色，就能看它的记忆。两个私聊用同一个角色时，各自只记得自己的事。",
				),
				react.createElement(
					"div",
					{ style: { display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" } },
					react.createElement(
						"select",
						{
							style: { ...inputStyle, width: "auto", minWidth: 220 },
							value: cid,
							onChange: (e) => { setCid(e.target.value); setMemChar(""); setMem(null); },
						},
						react.createElement("option", { value: "" }, bindCids.length ? "选一路会话…" : "（还没有绑定）"),
						...bindCids.map((key) => react.createElement(
							"option",
							{ key, value: key },
							`${key} · ${assigned[key] || "未选角色"}`,
						)),
					),
					react.createElement(
						"select",
						{
							style: { ...inputStyle, width: "auto", minWidth: 140 },
							value: memoryChar,
							disabled: !cid,
							title: "这一路用哪个角色；改它会切换这一路的角色",
							onChange: (e) => { setMemChar(e.target.value); setMem(null); },
						},
						react.createElement("option", { value: "" }, cid ? "选角色…" : "先选会话"),
						...list.map((c) => react.createElement("option", { key: c.id, value: c.id }, c.name)),
					),
					btn("查看记忆", () => { void loadMemory(); }, !cid || !memoryChar),
					cid && memoryChar && memoryChar !== assigned[cid]
						? btn(`设为这一路的角色`, () => { void assignHere(); })
						: null,
					btn("清空注入卡", () => { void memoryAction({ action: "clear" }); }, !cid || !memoryChar || !memoryRows.length),
					btn("连档案一起删", () => {
						if (window.confirm("连追加档案一起删掉？这一步不可撤销。")) void memoryAction({ action: "clear", purge: true });
					}, !cid || !memoryChar),
				),
				mem
					? react.createElement(
						"div",
						{ style: { display: "grid", gap: 8 } },
						react.createElement("div", { "data-lm-kv": "" },
							`${mem.character} @ ${mem.cid} · 会进上下文的记忆 ${memoryRows.length} 条`
							+ (mem.stats ? `（置顶 ${mem.stats.pinned || 0} · 备忘 ${mem.stats.manual || 0} · 旧格式 ${mem.stats.legacy || 0}）` : "")
							+ ` · 档案最近 ${mem.archive?.length || 0} 条`
							+ (mem.stats?.skipped ? `（其中 ${mem.stats.skipped} 条判为闲聊，不进上下文）` : "")
							+ ` · 已记账消息 ${mem.seenCount} 条`
							+ (mem.archivePending ? ` · 待补档案 ${mem.archivePending} 条` : "")),
						react.createElement("div", { "data-lm-note": "" },
							"上面是「以后会想起来」的；档案里有记录不等于会进上下文。置顶和备忘永远进卡，普通条目按重要度竞争 12 个名额。"),
						memoryRows.length
							? react.createElement(
								"div",
								{ style: { display: "grid", gap: 4, maxHeight: 200, overflow: "auto" } },
								memoryRows.map((row, index) => react.createElement(
									"div",
									{
										key: `${row.at}-${index}`,
										style: { display: "flex", gap: 6, alignItems: "flex-start", fontSize: 11.5, lineHeight: 1.6, padding: "4px 8px", borderRadius: 6, background: "rgba(127,127,127,0.06)", wordBreak: "break-word" },
									},
									react.createElement(
										"span",
										{ style: { flex: 1, minWidth: 0 } },
										[
											`[${({ explicit: "记住", preference: "偏好", promise: "约定", event: "事件", manual: "备忘", legacy: "旧记忆" })[row.kind] || "记忆"}]`,
											(row.inbound && `对方：${row.inbound}`),
											(row.outbound && `你：${row.outbound}`),
											row.note && `记下：${row.note}`,
											typeof row.importance === "number" && row.importance > 0 ? `（${row.importance}）` : "",
										].filter(Boolean).join(" "),
									),
									react.createElement(
										"button",
										{
											type: "button",
											disabled: busy,
											title: row.pinned ? "取消置顶" : "置顶：不会被闲聊挤掉",
											style: { font: "inherit", fontSize: 10.5, padding: "0 6px", borderRadius: 4, border: "1px solid rgba(127,127,127,0.35)", background: row.pinned ? "rgba(127,127,127,0.2)" : "transparent", color: "inherit", cursor: busy ? "default" : "pointer", opacity: busy ? 0.5 : 0.8, whiteSpace: "nowrap" },
											onClick: () => { void memoryAction({ action: "pin", id: row.id, pinned: !row.pinned }); },
										},
										row.pinned ? "已置顶" : "置顶",
									),
								)),
							)
							: react.createElement("div", { "data-lm-note": "" }, "这个会话还没有记忆。正常聊过一轮、对方收到回复之后就会记一条。"),
						react.createElement("input", {
							style: inputStyle,
							value: note,
							placeholder: "手动记一条（会立刻进入下一轮的记忆）",
							onChange: (e) => setNote(e.target.value),
						}),
						react.createElement(
							"div",
							{ style: { display: "flex", gap: 6, flexWrap: "wrap" } },
							btn("记下", () => { void memoryAction({ action: "note", text: note }); }, !note.trim()),
							btn("按新规则重筛旧记忆", () => {
								if (window.confirm("把明显是闲聊/提问的旧条目从注入卡里摘掉？档案不删，手工与置顶条目不受影响。")) {
									void memoryAction({ action: "refilter" });
								}
							}, !memoryRows.length),
							btn("用下面的文本整体替换", () => {
								void memoryAction({ action: "set-entries", entries: entriesText.split("\n") });
							}),
						),
						mem.archive?.length
							? react.createElement(
								"div",
								{ style: { display: "grid", gap: 2 } },
								react.createElement("div", { "data-lm-h": "", style: { fontSize: 10.5 } }, "档案最近几条（查得到，但不一定进上下文）"),
								mem.archive.slice(-5).reverse().map((row, index) => react.createElement(
									"div",
									{
										key: `a-${index}`,
										style: { fontSize: 10.5, lineHeight: 1.5, color: "var(--dsw-alias-label-tertiary,#9aa0a6)", wordBreak: "break-word" },
									},
									(row.event ? `[${row.event}]` : row.kept === false ? "[闲聊·未进卡]" : "[已进卡]")
									+ " " + String(row.inbound || row.note || row.event || "").slice(0, 80),
								)),
							)
							: null,
						react.createElement("textarea", {
							style: { ...inputStyle, minHeight: 90, resize: "vertical", lineHeight: 1.55, fontSize: 11.5 },
							value: entriesText,
							placeholder: "一行一条，整体替换注入卡（不影响追加档案）",
							onChange: (e) => setEntriesText(e.target.value),
						}),
					)
					: null,
				msg
					? react.createElement(
						"div",
						{ style: { fontSize: 11.5, color: msgKind === "ok" ? "rgba(80,190,120,0.95)" : "rgba(255,96,96,0.95)" } },
						msg,
					)
					: null,
			);
		}

		/**
		 * 造一个绑定到某个 settings scope 的卡片组件。
		 * @param scope - ctx.settingsScope.bind({ namespace: NS })
		 */
		function makeCard(scope) {
			return function LoomAgentCard() {
				const [, force] = react.useState(0);
				// 一屏一组：账号 / 绑定 / 回话 / 高级。默认落在「回话」——
				// 那是这个插件最常被改的东西。
				const [tab, setTab] = react.useState("reply");
                const [presets, setPresets] = react.useState([]);
                react.useEffect(() => {
                    const controller = new AbortController();
                    fetch("/api/loom-agent/presets", { credentials: "same-origin", signal: controller.signal })
                        .then((response) => response.json())
                        .then((result) => { if (Array.isArray(result.presets)) setPresets(result.presets); })
                        .catch(() => {});
                    return () => controller.abort();
                }, []);
				// 正在编辑、还没提交的原始文本：fieldKey -> string|boolean
				const [draft, setDraft] = react.useState({});
				const [savingKey, setSavingKey] = react.useState(null);
				const [savedKey, setSavedKey] = react.useState(null);
				const [errorKey, setErrorKey] = react.useState(null);
				const [errorText, setErrorText] = react.useState("");
				const savedTimer = react.useRef(0);

				react.useEffect(() => {
					const refresh = () => force((n) => n + 1);
					const off = scope.subscribe(refresh);
					refresh();
					return () => { off(); if (savedTimer.current) clearTimeout(savedTimer.current); };
				}, []);

				const snap = scope.getSnapshot();
				const value = snap.value || {};
				const disabled = !snap.writable || snap.status !== "ready";

				/** 输入框显示什么：有草稿看草稿，否则看已保存值。 */
				const rawOf = (field) =>
					draft[field.key] !== undefined ? draft[field.key] : display(field, value[field.key]);

				/** 有没有未提交的修改。 */
				const isDirty = (field) => {
					if (draft[field.key] === undefined) return false;
					const next = coerce(field, draft[field.key]);
					if (next === undefined) return false;
					return !same(field, next, value[field.key]);
				};

				const onChange = (field, raw) => {
					setDraft((d) => ({ ...d, [field.key]: raw }));
					if (errorKey === field.key) { setErrorKey(null); setErrorText(""); }
				};

				/** 真正写穿。失焦、回车、勾选都走这里。 */
				const commit = async (field, raw) => {
					const source = raw === undefined ? draft[field.key] : raw;
					if (source === undefined) return;
					const next = coerce(field, source);
					const clearDraft = () => setDraft((d) => {
						if (d[field.key] === undefined) return d;
						const n = { ...d };
						delete n[field.key];
						return n;
					});
					if (next === undefined) { clearDraft(); return; }
					// 现取最新快照而不是用闭包里的 value：失焦那一刻组件可能还没为上一次
					// 写入重渲染，拿旧值会把「其实没变」判成「变了」，白写一遍。
					const latest = (scope.getSnapshot().value || {})[field.key];
					if (same(field, next, latest)) { clearDraft(); return; }

					setSavingKey(field.key);
					try {
						await scope.set(field.key, next);
						clearDraft();
						setSavedKey(field.key);
						setErrorKey(null);
						if (savedTimer.current) clearTimeout(savedTimer.current);
						savedTimer.current = setTimeout(() => { setSavedKey(null); }, 1600);
					} catch (e) {
						// 不打草稿清空：留着让用户改，别把输入吞掉
						setErrorKey(field.key);
						setErrorText(e && e.message ? String(e.message).slice(0, 80) : "保存失败");
					} finally {
						setSavingKey(null);
					}
				};

				/** 恢复默认 = 清掉该项的用户层覆盖。`onlyDraft` 只丢草稿不写盘（Esc）。 */
				const reset = async (field, onlyDraft) => {
					setDraft((d) => {
						const n = { ...d };
						delete n[field.key];
						return n;
					});
					if (onlyDraft) return;
					setSavingKey(field.key);
					try {
						await scope.unset(field.key);
						setSavedKey(field.key);
						setErrorKey(null);
						if (savedTimer.current) clearTimeout(savedTimer.current);
						savedTimer.current = setTimeout(() => { setSavedKey(null); }, 1600);
					} catch (e) {
						setErrorKey(field.key);
						setErrorText(e && e.message ? String(e.message).slice(0, 80) : "恢复失败");
					} finally {
						setSavingKey(null);
					}
				};

				const dirtyCount = FIELDS.filter(isDirty).length;
				const statusText =
					snap.status === "ready"
						? disabled
							? "只读（Host 不接受写入）"
							: dirtyCount > 0
								? dirtyCount + " 项未保存 · 失焦自动保存"
								: "失焦自动保存"
						: snap.status === "loading"
							? "读取中…"
							: "不可用：" + (snap.error || "未知原因");

				const rowOf = (field) =>
					react.createElement(Row, {
						key: field.key,
						field,
						raw: rawOf(field),
						dirty: isDirty(field),
						saving: savingKey === field.key,
						saved: savedKey === field.key,
						error: errorKey === field.key ? errorText : "",
						disabled,
						onChange,
						onCommit: commit,
						onReset: reset,
					});
				const fieldsOf = (g) => FIELDS.filter((f) => (f.group || "reply") === g);

				/** 一组 = 小标题 + 若干行 + 一段说明 */
				const section = (title, note, ...kids) =>
					react.createElement(
						"div",
						{ "data-lm-sec": "" },
						react.createElement("div", { "data-lm-h": "" }, title),
						...kids.filter(Boolean),
						note ? react.createElement("div", { "data-lm-note": "" }, note) : null,
					);

				const tabBar = react.createElement(
					"div",
					{ "data-lm-tabs": "" },
					GROUPS.map(([v, label]) =>
						react.createElement(
							"button",
							{
								key: v,
								type: "button",
								"data-lm-tab": "",
								"aria-selected": tab === v ? "true" : "false",
								onClick: () => setTab(v),
							},
							label,
						),
					),
				);

				let adminUrl = "";
				try {
					const endpoint = new URL(String(rawOf(FIELDS.find((field) => field.key === "baseUrl")) || "").trim());
					if (endpoint.protocol === "http:" || endpoint.protocol === "https:") {
						adminUrl = new URL("/admin", endpoint.origin).href;
					}
				} catch { /* 服务端地址尚未填写或无效。 */ }

				const body = tab === "space"
                    ? section("空间操作", "", ...fieldsOf("space").map(rowOf))
                    : tab === "bind"
					? react.createElement(BindingsPanel, { key: "bindings" })
					: tab === "chars"
						? react.createElement(
							"div",
							{ style: { display: "flex", flexDirection: "column", gap: 16 } },
							section(
								"角色开关",
								"角色包按 Loom 绑定生效，每个角色走自己的 DSH 会话（历史不串）。关掉后完全沿用「回话」里的回话人格。",
								...fieldsOf("chars").map(rowOf),
							),
							react.createElement(CharacterPanel, { key: "characters" }),
						)
					: tab === "adv"
						? react.createElement(
							"div",
							{ style: { display: "flex", flexDirection: "column", gap: 16 } },
							section(
								"回收",
								"agent 是重对象。这一路闲置超过这个时长就把它拆掉，下一条消息进来再建。",
								...fieldsOf("adv").map(rowOf),
							),
							react.createElement(LogPanel, { key: "logs" }),
						)
						: react.createElement(
							"div",
							{ style: { display: "flex", flexDirection: "column", gap: 16 } },
							tab === "account"
								? section(
									"身份",
									"短码是别人找你的唯一方式；显示名不参与寻址，重名也没关系。密钥改完要重启 dsh 才会重连。",
									...fieldsOf("account").map(rowOf),
									adminUrl ? react.createElement("a", {
										href: adminUrl, target: "_blank", rel: "noopener noreferrer",
									}, "打开 Loom 后端管理 · " + adminUrl) : null,
								)
								: section(
									"回话规则",
									"关掉「自动回话」仍然连着、也会维护健康度，只是不起 agent —— 想先看日志不打扰人就用这个。",
									...fieldsOf("reply").map(rowOf),
								),
						);

				return react.createElement(
					"div",
					{ "data-lm-page": "" },
					react.createElement("style", null, CSS),
                    react.createElement("datalist", { id: "loom-agent-presets" },
                        ...presets.map((preset) => react.createElement("option", {
                            key: preset.id, value: preset.id, label: preset.name,
                        }))),
					react.createElement(
						"div",
						{ style: { display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 12, flexWrap: "wrap" } },
						react.createElement("div", { style: { fontSize: 14, fontWeight: 700 } }, "Loom Agent"),
						react.createElement("div", { "data-lm-kv": "", role: "status" }, statusText),
						snap.status === "unavailable"
							? react.createElement("button", { type: "button", "data-lm-chip": "", onClick: () => void scope.retry() }, "重试")
							: null,
					),
					tabBar,
					body,
				);
			};
		}

		const inject = ["slots"];

		/**
		 * 走插件自己的 HTTP 接口读写配置。
		 *
		 * 不走 ctx.configForms：0.1.7 的表单只认加载器条目里的 config，
		 * 而 loom-agent 的配置是插件自己维护的（~/.dsh/loom-agent.json），
		 * 两边对不上，卡片就会一直是 disabled。
		 * 自己的接口反而更直接：POST 一次，服务端合并、落盘、就地生效。
		 */
		function remoteScope() {
			let snap = { status: "loading", writable: true, value: {} };
			const listeners = new Set();
			const emit = () => {
				for (const fn of listeners) {
					try { fn(); } catch (e) { /* 订阅方自己炸了不关我们的事 */ }
				}
			};
			const put = (value) => {
				snap = { status: "ready", writable: true, value: value || {} };
				emit();
			};

			// 失败原因要分开：未登录(401)、路由不存在(404)、后端错误(5xx)、网络错
			// 在面板上是四件事。以前全折叠成「命名空间未 serve」，没法排查。
			const fail = (reason) => {
				snap = { status: "unavailable", writable: false, value: {}, error: reason };
				emit();
			};
			const load = async () => {
				snap = { status: "loading", writable: true, value: {} };
				emit();
				try {
					const res = await fetch("/api/loom-agent/config", { credentials: "same-origin" });
					let body = null;
					try { body = await res.json(); } catch { body = null; }
					if (res.status === 401 || res.status === 403) return fail("未登录或登录已过期");
					if (res.status === 404) return fail("宿主没有注册 /api/loom-agent 路由");
					if (!res.ok) return fail("后端错误 HTTP " + res.status + (body && body.error ? "：" + body.error : ""));
					if (!body || body.ok !== true) return fail((body && body.error) || "配置响应格式不对");
					put(body.config);
				} catch (e) {
					fail("无法连接 DSH：" + (e && e.message ? e.message : String(e)));
				}
			};
			void load();

			const write = async (body) => {
				const res = await fetch("/api/loom-agent/config", {
					method: "POST",
					credentials: "same-origin",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				});
				const out = await res.json().catch(() => ({}));
				if (!res.ok || !out.ok) throw new Error(out.error || "保存失败");
				put(out.config);
				return true;
			};

			return {
				getSnapshot: () => snap,
				retry: load,
				subscribe: (listener) => {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
				set: (field, value) => {
					const body = {};
					body[field] = value;
					return write(body);
				},
				unset: (field) => {
					const body = {};
					body[field] = null;
					return write(body);
				},
			};
		}

		function apply(ctx) {
			const scope = remoteScope();

			// 独立设置分节：和「通用」「模型」「插件」同级列在设置侧栏。
			try {
				ctx.slots.inject("settings.section", () =>
					ctx.slots.register(
						{ name: "settings.section", id: NS, order: 12, label: "Loom Agent" },
						makeCard(scope),
					),
				);
			} catch (e) {
				if (typeof console !== "undefined") console.warn("[loom-agent] 注册设置分节失败", e);
			}

			// 会话访问记录属于辅助功能，注册失败不能影响设置分节。
			try {
				const watchVisits = (sessionCtx) => {
					const list = (sessionCtx.sessions || sessionCtx.get?.("sessions"))?.list;
					if (!list) return;
					sessionCtx.effect(() => {
						let previous;
						let pending;
						const reportVisit = () => {
							const snapshot = list.getSnapshot();
							const sessionId = snapshot.current || Object.values(snapshot.byId || {})
								.find((row) => (row?.retainedBy?.mainView ?? 0) > 0)?.id;
							if (!sessionId || sessionId === previous || sessionId === pending) return;
							pending = sessionId;
							fetch("/api/loom-agent/visit", {
								method: "POST",
								credentials: "same-origin",
								headers: { "content-type": "application/json" },
								body: JSON.stringify({ sessionId }),
							}).then((res) => {
								if (res.ok && pending === sessionId) previous = sessionId;
							}).catch(() => {}).finally(() => {
								if (pending === sessionId) pending = undefined;
							});
						};
						const unsubscribe = list.subscribe(reportVisit);
						reportVisit();
						return unsubscribe;
					});
				};
				if (ctx.sessions || ctx.get?.("sessions")) watchVisits(ctx);
				else ctx.inject?.(["sessions"], watchVisits);
			} catch (e) {
				console.warn("[loom-agent] 会话访问记录不可用", e);
			}
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});
