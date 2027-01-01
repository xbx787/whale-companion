/**
 * 给 0.3.0 的 DSH 运行时补宿主依赖的 ACP 扩展方法。
 *
 * 0.3.0 的 dsh-acp 换成了标准 @agentclientprotocol/sdk 实现，0.2.1 的补丁锚点
 * 全部失效。这里按 0.3.0 的结构重新注入：session/steer、session/compact、
 * session/usage、session/answer、session/plan、session/subagent_interrupt、
 * session/subagent_prompt、session/question，以及子代理事件桥和思考流式。
 *
 * 每条补丁各自检查标记、各自幂等；缺哪条补哪条。
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')

const pnpmRoot = path.resolve(__dirname, '..', 'reference', 'dsh-runtime', 'node_modules', '.pnpm')

function findAcpIndex() {
  if (!fs.existsSync(pnpmRoot)) return null
  for (const name of fs.readdirSync(pnpmRoot)) {
    if (!name.startsWith('@deepseek-ai+dsh-acp@0.3.')) continue
    const file = path.join(pnpmRoot, name, 'node_modules', '@deepseek-ai', 'dsh-acp', 'lib', 'index.js')
    if (fs.existsSync(file)) return file
  }
  return null
}

const file = findAcpIndex()
if (!file) {
  console.error('找不到 0.3 的 dsh-acp 的 index.js；确认 reference/dsh-runtime 已安装。')
  process.exit(1)
}

let source = fs.readFileSync(file, 'utf8')
const changes = []

function apply(label, marker, from, to) {
  if (source.includes(marker)) {
    changes.push(`${label}: 已存在`)
    return
  }
  if (!source.includes(from)) {
    console.error(`补丁锚点不存在（${label}），DSH 0.3.0 的结构可能变了。`)
    process.exit(1)
  }
  source = source.replace(from, to)
  changes.push(`${label}: 已应用`)
}

// ---- AcpSession 方法：插在 async prompt(params, imageEnabled, requestSignal) 前 ----
const sessionMethods = `	/** 宿主插话：投递到当前回合的下一步边界。 */
	async steer(params, imageEnabled) {
		this.assertActive();
		const admissionController = new AbortController();
		let content;
		try {
			content = await admitAcpPrompt(this.ctx, this.agent.model.current(), params.prompt, imageEnabled, admissionController.signal);
		} catch (error) {
			if (error instanceof AcpContentError) throw error.kind === "invalid" ? invalidParams$1(error.message) : internalError$1(error.message);
			throw error;
		}
		const message = createUserMessage({ content, source: { kind: "user" } });
		try {
			this.agent.steer(message);
		} catch (error) {
			throw internalError$1(\`steer was not queued: \${errorChain(error)}\`);
		}
		return { queued: true, messageId: message.id };
	}
	/** 按需读取实时上下文占用。 */
	async usage(params) {
		this.assertActive();
		const session = this.agent.session;
		const size = session.requestContext()?.contextWindow;
		const meter = this.ctx.get("tokenMeter");
		if (size === void 0 || meter === void 0) return {};
		return { used: meter.measure(session).totalTokens, size };
	}
	/** 手动压缩。 */
	async compact(params, signal) {
		this.assertActive();
		const compaction = this.ctx.get("compaction");
		if (compaction === void 0) throw internalError$1("compaction service is unavailable");
		try {
			const result = await compaction.compactNow(this.agent, signal, randomUUID());
			return { shadowed: result.shadowedSeqs.length, tokens: result.shadowedTokenCount };
		} catch (error) {
			throw internalError$1(\`manual compaction failed: \${errorChain(error)}\`);
		}
	}
	/** 把 user-questions 的提问交给 ACP 客户端并等待答案。 */
	async askHost(request) {
		if (typeof this.requestHost !== "function") throw internalError$1("no ACP question channel");
		const questions = request.questions.map((question) => ({
			id: question.id,
			question: question.question,
			...question.header === void 0 ? {} : { header: question.header },
			...question.options === void 0 ? {} : { options: question.options },
			...question.multiSelect === void 0 ? {} : { multiSelect: question.multiSelect }
		}));
		const result = await this.requestHost({ method: "session/question", params: { sessionId: this.agent.session.id, questions } });
		return { answers: result.answers };
	}
	/** 交付一批提问答案。 */
	async answer(params) {
		this.assertActive();
		const service = this.ctx.get("userQuestions");
		if (service === void 0) throw internalError$1("user-questions service is unavailable");
		try {
			return { accepted: service.answer(this.agent, params.callId, { answers: params.answers }) };
		} catch (error) {
			throw internalError$1(\`answer was not accepted: \${errorChain(error)}\`);
		}
	}
	/** 宿主的计划模式开关。 */
	async setPlan(params) {
		this.assertActive();
		const plan = this.ctx.get("planMode");
		if (plan === void 0) throw internalError$1("plan mode service is unavailable");
		plan.set(this.agent, params.active === true);
		return { active: params.active === true };
	}
	/** 宿主的审批模式切换：写会话的 permission/preset，旧会话也能立刻生效。 */
	async setPermission(params) {
		this.assertActive();
		const presets = this.ctx.get("permissionPresets");
		if (presets === void 0) throw internalError$1("permission presets service is unavailable");
		presets.setPreset({ sessionId: this.agent.session.id, preset: params.preset });
		return { preset: params.preset };
	}
	/** 宿主停止一个子代理。 */
	async interruptSubagent(params) {
		this.assertActive();
		const subagents = this.ctx.get("subagents");
		if (subagents === void 0) throw internalError$1("subagent service is unavailable");
		subagents.interrupt(params.childSessionId, { kind: "ancestor", agent: this.agent });
		return { accepted: true };
	}
	/** 宿主给一个可续聊的子代理发消息。 */
	async promptSubagent(params) {
		this.assertActive();
		const subagents = this.ctx.get("subagents");
		if (subagents === void 0) throw internalError$1("subagent service is unavailable");
		const receipt = await subagents.prompt({
			requestId: brandString("subagent-" + this.agent.session.id + "-" + params.childSessionId + "-" + Date.now()),
			parentSessionId: this.agent.session.id,
			childSessionId: params.childSessionId,
			mode: "continuable",
			delivery: params.delivery === "steer" ? "steer" : "queue",
			content: [{ type: "text", text: String(params.text ?? "") }]
		}, AbortSignal.timeout(30000));
		return { accepted: receipt !== void 0 };
	}
`
apply(
  'AcpSession.steer/compact/usage/answer/plan/subagent/askHost',
  'async steer(params, imageEnabled) {',
  '\tasync prompt(params, imageEnabled, requestSignal) {',
  `${sessionMethods}\tasync prompt(params, imageEnabled, requestSignal) {`
)

// ---- implementation 转发方法 ----
const implMethods = `		async steer(params, imageEnabled) {
			assertOpen();
			return requireSession(brandString(params.sessionId)).steer(params, imageEnabled);
		},
		async usage(params) {
			assertOpen();
			return requireSession(brandString(params.sessionId)).usage(params);
		},
		async compact(params, signal) {
			assertOpen();
			return requireSession(brandString(params.sessionId)).compact(params, signal);
		},
		async answer(params) {
			assertOpen();
			return requireSession(brandString(params.sessionId)).answer(params);
		},
		async setPlan(params) {
			assertOpen();
			return requireSession(brandString(params.sessionId)).setPlan(params);
		},
		async setPermission(params) {
			assertOpen();
			return requireSession(brandString(params.sessionId)).setPermission(params);
		},
		async interruptSubagent(params) {
			assertOpen();
			return requireSession(brandString(params.sessionId)).interruptSubagent(params);
		},
		async promptSubagent(params) {
			assertOpen();
			return requireSession(brandString(params.sessionId)).promptSubagent(params);
		},
`
apply(
  'implementation.steer/compact/usage/answer/plan/subagent',
  'implementation.steer',
  '\t\tasync prompt(params, requestSignal) {',
  `${implMethods}\t\tasync prompt(params, requestSignal) {`
)

// ---- onRequest 注册 ----
const cancelRegister = '.onNotification(methods.agent.session.cancel, ({ params }) => implementation.cancel(params))'
apply(
  'session/steer 等注册',
  '.onRequest("session/steer"',
  `${cancelRegister}.connect(stream);`,
  `${cancelRegister}.onRequest("session/steer", null, ({ params }) => implementation.steer(params, imagePromptEnabled)).onRequest("session/usage", null, ({ params }) => implementation.usage(params)).onRequest("session/compact", null, ({ params, signal }) => implementation.compact(params, signal)).onRequest("session/answer", null, ({ params }) => implementation.answer(params)).onRequest("session/plan", null, ({ params }) => implementation.setPlan(params)).onRequest("session/permission", null, ({ params }) => implementation.setPermission(params)).onRequest("session/subagent_interrupt", null, ({ params }) => implementation.interruptSubagent(params)).onRequest("session/subagent_prompt", null, ({ params }) => implementation.promptSubagent(params)).connect(stream);`
)

// ---- requestHost：每个会话拿到的 server→client 请求通道 ----
if (!source.includes('record.requestHost = (payload)')) {
  const setAnchor = '\t\t\tsessions.set(sessionId, record);'
  if (!source.includes(setAnchor)) {
    console.error('补丁锚点不存在（requestHost），DSH 0.3.0 的结构可能变了。')
    process.exit(1)
  }
  source = source.replaceAll(setAnchor, `${setAnchor}
\t\t\trecord.requestHost = (payload) => conn.request(payload.method, payload.params);`)
  changes.push('requestHost: 已应用')
} else {
  changes.push('requestHost: 已存在')
}

// ---- user-questions 应答者 + 子代理事件桥 + 思考流式：插在 ctx.on("session/event") 前 ----
const ctxListeners = `	ctx.on("user-questions/request", (request, next) => {
		const agent = request.agent;
		const record = agent === void 0 ? void 0 : ownedRecord(agent);
		if (record === void 0) return next();
		return record.askHost(request);
	});
	const subagentCalls = /* @__PURE__ */ new Map();
	const acpRecordFor = (sessionId) => {
		for (const record of sessions.values()) if (record.agent.session.id === sessionId) return record;
		return void 0;
	};
	ctx.on("agent/assistant-stream", (payload) => {
		const record = payload.agent === void 0 ? void 0 : ownedRecord(payload.agent);
		if (record === void 0) return;
		const frame = payload.frame;
		if (frame === void 0 || frame.type !== "chunk") return;
		const chunk = frame.chunk;
		if (chunk === void 0 || typeof chunk.text !== "string" || chunk.text.length === 0) return;
		const update = chunk.type === "reasoning-delta"
			? { sessionUpdate: "agent_thought_chunk", messageId: frame.attemptId, content: { type: "text", text: chunk.text } }
			: chunk.type === "text-delta"
				? { sessionUpdate: "agent_message_chunk", messageId: frame.attemptId, content: { type: "text", text: chunk.text } }
				: void 0;
		if (update === void 0) return;
		void notify({ sessionId: record.agent.session.id, update });
	});
`
apply(
  'user-questions 应答者 + assistant-stream',
  'user-questions/request',
  '\tctx.on("session/event", (session, event) => {',
  `${ctxListeners}\tctx.on("session/event", (session, event) => {`
)

// ---- 子代理事件桥 ----
const subagentBridge = `	const childCalls = /* @__PURE__ */ new Map();
	ctx.on("session/event", (session, event) => {
		const owner = acpRecordFor(session.header.id);
		if (owner !== void 0) {
			if (event.type === "tool/call" && /^subagent/u.test(String(event.data.name ?? ""))) {
				const list = subagentCalls.get(session.header.id) ?? [];
				list.push(event.data.callId);
				subagentCalls.set(session.header.id, list);
			} else if (event.type === "tool/result") {
				const list = subagentCalls.get(session.header.id);
				const id = event.data.message?.toolCallId ?? event.data.callId;
				if (list !== void 0) {
					const index = list.indexOf(id);
					if (index >= 0) list.splice(index, 1);
				}
			}
			return;
		}
		const parentId = session.header.parentSession;
		if (parentId === void 0 || acpRecordFor(parentId) === void 0) return;
		if (event.type !== "tool/call" && event.type !== "tool/result") return;
		const list = subagentCalls.get(parentId) ?? [];
		const data = event.data;
		let assigned = childCalls.get(session.header.id);
		if (assigned === void 0) {
			assigned = list.shift();
			childCalls.set(session.header.id, assigned);
		}
		void notify({
			sessionId: parentId,
			update: {
				sessionUpdate: "subagent_event",
				childId: session.header.id,
				parentCallId: assigned,
				phase: event.type === "tool/call" ? "start" : "result",
				callId: event.type === "tool/call" ? data.callId : data.message?.toolCallId ?? data.callId,
				toolName: event.type === "tool/call" ? String(data.name ?? "工具") : void 0,
				input: event.type === "tool/call" ? data.arguments : void 0,
				output: event.type === "tool/result" ? data.message?.content : void 0,
				isError: event.type === "tool/result" ? data.message?.isError === true : false
			}
		});
	});
`
apply(
  '子代理事件桥',
  'childCalls.get(session.header.id)',
  '\tctx.on("session/event", (session, event) => {',
  `${subagentBridge}\tctx.on("session/event", (session, event) => {`
)

// ---- 提交后的 reasoning/text 不再重复发（流式已逐段送过） ----
if (!source.includes('if (block.type === "reasoning") continue;')) {
  const start = source.indexOf('if (block.type === "reasoning") {')
  const tail = '\t\t\tcontinue;\n\t\t}'
  const end = start < 0 ? -1 : source.indexOf(tail, start)
  if (start < 0 || end < 0) {
    console.error('补丁锚点不存在（reasoning 去重），DSH 0.3.0 的结构可能变了。')
    process.exit(1)
  }
  source = `${source.slice(0, start)}if (block.type === "reasoning") continue;${source.slice(end + tail.length)}`
  changes.push('reasoning 去重: 已应用')
} else {
  changes.push('reasoning 去重: 已存在')
}
if (!source.includes('if (block.type === "text") continue;')) {
  const textAnchor = '\t\tconst content = await assistantBlockToAcp(ctx, block);'
  if (!source.includes(textAnchor)) {
    console.error('补丁锚点不存在（正文去重），DSH 0.3.0 的结构可能变了。')
    process.exit(1)
  }
  source = source.replace(textAnchor, `\t\tif (block.type === "text") continue;\n${textAnchor}`)
  changes.push('正文去重: 已应用')
} else {
  changes.push('正文去重: 已存在')
}

// ---- agent-loop 流事件要带上是哪个 agent ----
{
  const loopDir = fs.readdirSync(pnpmRoot).find((name) => name.startsWith('@deepseek-ai+dsh-agent-loop'))
  if (!loopDir) {
    console.error('找不到 dsh-agent-loop，思考流式补丁无法应用。')
    process.exit(1)
  }
  const loopFile = path.join(pnpmRoot, loopDir, 'node_modules', '@deepseek-ai', 'dsh-agent-loop', 'lib', 'index.js')
  let loopSource = fs.readFileSync(loopFile, 'utf8')
  const emitAnchor = 'this.dispatch.emit("agent/assistant-stream", { frame });'
  if (!loopSource.includes('{ agent: this, frame }')) {
    if (!loopSource.includes(emitAnchor)) {
      console.error('补丁锚点不存在（agent-loop assistant-stream），DSH 0.3.0 的结构可能变了。')
      process.exit(1)
    }
    loopSource = loopSource.replace(emitAnchor, 'this.dispatch.emit("agent/assistant-stream", { agent: this, frame });')
    fs.writeFileSync(loopFile, loopSource, 'utf8')
    changes.push('agent-loop 流事件带 agent: 已应用')
  } else {
    changes.push('agent-loop 流事件带 agent: 已存在')
  }
  // ---- 插话在模型流式生成时立刻生效：中止当前 step 的流，下一步直接带上插话 ----
  {
    const fieldAnchor = 'this.runtimeContext = new RuntimeContextProjection(this.ctx, session);'
    const steerAnchor = '\tsteer(input) {\n\t\tthis.send(input, "next-step", true);\n\t}'
    const buildAnchor = '\t\t\tconst request = this.buildRequest(config, preparedCall, assembly.tools, {\n\t\t\t\tturn,\n\t\t\t\tstep\n\t\t\t}, startsRequestSeries, signal);'
    const streamAnchor = '\t\t\tlet started = false;\n\t\t\ttry {\n\t\t\t\tconst stream = preparedCall?.stream(request) ?? this.loopCtx.llm.stream(request);\n\t\t\t\tsignal.throwIfAborted();\n\t\t\t\tlive.start();\n\t\t\t\tstarted = true;\n\t\t\t\tfor await (const chunk of stream) {\n\t\t\t\t\tsignal.throwIfAborted();\n\t\t\t\t\tlive.push(chunk);\n\t\t\t\t}\n\t\t\t\tsignal.throwIfAborted();\n\t\t\t} catch (error) {\n\t\t\t\tif (!started) throw error;\n\t\t\t\ttry {\n\t\t\t\t\tif (signal.aborted) {'
    const throwAnchor = '\t\t\t\t} catch (settlementError) {\n\t\t\t\t\tthrow new AggregateError([error, settlementError], "Assistant stream failed and its durable settlement was rejected", { cause: error });\n\t\t\t\t}\n\t\t\t\tthrow error;\n\t\t\t}'
    if (loopSource.includes('this.steerAbort')) {
      changes.push('agent-loop 插话立即生效: 已存在')
    } else {
      for (const [label, anchor] of [['字段', fieldAnchor], ['steer', steerAnchor], ['buildRequest', buildAnchor], ['流式', streamAnchor], ['throw', throwAnchor]]) {
        if (!loopSource.includes(anchor)) {
          console.error(`补丁锚点不存在（agent-loop ${label}），DSH 0.3.0 的结构可能变了。`)
          process.exit(1)
        }
      }
      loopSource = loopSource.replace(fieldAnchor, fieldAnchor + '\n\t\tthis.steerAbort = void 0;')
      loopSource = loopSource.replace(steerAnchor, [
        '\tsteer(input) {',
        '\t\tthis.send(input, "next-step", true);',
        '\t\t// 模型正在流式生成时立刻收掉这一段，下一步直接带着插话重开；',
        '\t\t// 工具执行中 steerAbort 已清，不打断工具，等这一步结束再消费插话。',
        '\t\tif (this.phase.kind === "running" && this.steerAbort !== void 0 && !this.phase.abort.signal.aborted) this.steerAbort.abort();',
        '\t}'
      ].join('\n'))
      loopSource = loopSource.replace(buildAnchor, [
        '\t\t\tconst stepAbort = new AbortController();',
        '\t\t\tthis.steerAbort = stepAbort;',
        '\t\t\tconst stepSignal = AbortSignal.any([signal, stepAbort.signal]);',
        '\t\t\tconst request = this.buildRequest(config, preparedCall, assembly.tools, {',
        '\t\t\t\tturn,',
        '\t\t\t\tstep',
        '\t\t\t}, startsRequestSeries, stepSignal);'
      ].join('\n'))
      loopSource = loopSource.replace(streamAnchor, [
        '\t\t\tlet started = false;',
        '\t\t\ttry {',
        '\t\t\t\tconst stream = preparedCall?.stream(request) ?? this.loopCtx.llm.stream(request);',
        '\t\t\t\tstepSignal.throwIfAborted();',
        '\t\t\t\tlive.start();',
        '\t\t\t\tstarted = true;',
        '\t\t\t\tfor await (const chunk of stream) {',
        '\t\t\t\t\tstepSignal.throwIfAborted();',
        '\t\t\t\t\tlive.push(chunk);',
        '\t\t\t\t}',
        '\t\t\t\tstepSignal.throwIfAborted();',
        '\t\t\t\tif (this.steerAbort === stepAbort) this.steerAbort = void 0;',
        '\t\t\t} catch (error) {',
        '\t\t\t\tif (this.steerAbort === stepAbort) this.steerAbort = void 0;',
        '\t\t\t\tif (!started) {',
        '\t\t\t\t\tif (stepAbort.signal.aborted && !signal.aborted) return;',
        '\t\t\t\t\tthrow error;',
        '\t\t\t\t}',
        '\t\t\t\ttry {',
        '\t\t\t\t\tif (stepSignal.aborted) {'
      ].join('\n'))
      loopSource = loopSource.replace(throwAnchor, [
        '\t\t\t\t} catch (settlementError) {',
        '\t\t\t\t\tthrow new AggregateError([error, settlementError], "Assistant stream failed and its durable settlement was rejected", { cause: error });',
        '\t\t\t\t}',
        '\t\t\t\tif (stepAbort.signal.aborted && !signal.aborted) return;',
        '\t\t\t\tthrow error;',
        '\t\t\t}'
      ].join('\n'))
      fs.writeFileSync(loopFile, loopSource, 'utf8')
      changes.push('agent-loop 插话立即生效: 已应用')
    }
  }
}

// ---- 编辑守卫放宽：没读过也能改（编辑时仍会读当前内容） ----
{
  const policyDir = fs.readdirSync(pnpmRoot).find((name) => name.startsWith('@deepseek-ai+dsh-fs-observa'))
  if (!policyDir) {
    console.error('找不到 dsh-fs-observation-policy，编辑守卫补丁无法应用。')
    process.exit(1)
  }
  const policyFile = path.join(pnpmRoot, policyDir, 'node_modules', '@deepseek-ai', 'dsh-fs-observation-policy', 'lib', 'index.js')
  let policy = fs.readFileSync(policyFile, 'utf8')
  const guard = 'if (!owner || prior === void 0) throw new FsError(`${verb} requires reading "${target.displayPath}" first`, "FS_NOT_OBSERVED");'
  if (policy.includes(guard)) {
    policy = policy.replace(guard, 'if (!owner || prior === void 0) return;')
    fs.writeFileSync(policyFile, policy, 'utf8')
    changes.push('编辑未读放行: 已应用')
  } else if (policy.includes('if (!owner || prior === void 0) return;')) {
    changes.push('编辑未读放行: 已存在')
  } else {
    console.error('补丁锚点不存在（fs-observation-policy），DSH 0.3.0 的结构可能变了。')
    process.exit(1)
  }
}

// ---- MCP 工具调用超时：默认 60 秒不够提问卡等用户作答 ----
{
  const from = 'const DEFAULT_TOOL_CALL_TIMEOUT_MS = 6e4;'
  const to = 'const DEFAULT_TOOL_CALL_TIMEOUT_MS = 18e5;'
  let applied = 0
  let already = 0
  let seen = 0
  for (const dir of fs.readdirSync(pnpmRoot)) {
    const mcpFile = path.join(pnpmRoot, dir, 'node_modules', '@deepseek-ai', 'dsh-mcp-client', 'lib', 'index.js')
    if (!fs.existsSync(mcpFile)) continue
    seen += 1
    let mcpSource = fs.readFileSync(mcpFile, 'utf8')
    if (mcpSource.includes(to)) { already += 1; continue }
    if (!mcpSource.includes(from)) {
      console.error(`补丁锚点不存在（MCP 工具超时，${dir}），DSH 0.3.0 的结构可能变了。`)
      process.exit(1)
    }
    mcpSource = mcpSource.replace(from, to)
    fs.writeFileSync(mcpFile, mcpSource, 'utf8')
    applied += 1
  }
  if (!seen) {
    console.error('找不到 dsh-mcp-client，MCP 工具超时补丁无法应用。')
    process.exit(1)
  }
  changes.push(`MCP 工具超时 30 分钟: 已应用 ${applied} 处，已存在 ${already} 处`)
}

// ---- 采样参数：宿主从设置里传温度与 top_p ----
{
  const anchor = '...options.temperature === void 0 ? {} : { temperature: options.temperature },'
  const injected = `${anchor}
\t\t...(process.env.DESKTOP_PET_TEMPERATURE === void 0 ? {} : { temperature: Number(process.env.DESKTOP_PET_TEMPERATURE) }),
\t\t...(process.env.DESKTOP_PET_TOP_P === void 0 ? {} : { top_p: Number(process.env.DESKTOP_PET_TOP_P) }),`
  let applied = 0
  let already = 0
  let seen = 0
  for (const dir of fs.readdirSync(pnpmRoot)) {
    const deepseekFile = path.join(pnpmRoot, dir, 'node_modules', '@deepseek-ai', 'dsh-llm-deepseek', 'lib', 'index.js')
    if (!fs.existsSync(deepseekFile)) continue
    seen += 1
    let deepseekSource = fs.readFileSync(deepseekFile, 'utf8')
    if (deepseekSource.includes('DESKTOP_PET_TEMPERATURE')) { already += 1; continue }
    if (!deepseekSource.includes(anchor)) {
      console.error(`采样参数补丁锚点不存在（${dir}），DSH 0.3.0 的结构可能变了。`)
      process.exit(1)
    }
    deepseekSource = deepseekSource.replace(anchor, injected)
    fs.writeFileSync(deepseekFile, deepseekSource, 'utf8')
    applied += 1
  }
  if (!seen) {
    console.error('找不到 dsh-llm-deepseek，采样参数补丁无法应用。')
    process.exit(1)
  }
  changes.push(`采样参数注入: 已应用 ${applied} 处，已存在 ${already} 处`)
}

// ---- session/permission（单独补丁：0.3.0 的 defaultPreset 只影响新会话，旧会话要显式切） ----
if (!source.includes('async setPermission(params) {')) {
  const anchor = '\t/** 宿主的计划模式开关。 */'
  if (!source.includes(anchor)) {
    console.error('补丁锚点不存在（AcpSession.setPermission），DSH 0.3.0 的结构可能变了。')
    process.exit(1)
  }
  source = source.replace(anchor, `\t/** 宿主的审批模式切换：写会话的 permission/preset，旧会话也能立刻生效。 */
\tasync setPermission(params) {
\t\tthis.assertActive();
\t\tconst presets = this.ctx.get("permissionPresets");
\t\tif (presets === void 0) throw internalError$1("permission presets service is unavailable");
\t\tpresets.setPreset({ sessionId: this.agent.session.id, preset: params.preset });
\t\treturn { preset: params.preset };
\t}
${anchor}`)
  changes.push('AcpSession.setPermission: 已应用')
} else {
  changes.push('AcpSession.setPermission: 已存在')
}
if (!source.includes('return requireSession(brandString(params.sessionId)).setPermission(params);')) {
  const anchor = '\t\tasync setPlan(params) {\n\t\t\tassertOpen();\n\t\t\treturn requireSession(brandString(params.sessionId)).setPlan(params);\n\t\t},'
  if (!source.includes(anchor)) {
    console.error('补丁锚点不存在（implementation.setPermission），DSH 0.3.0 的结构可能变了。')
    process.exit(1)
  }
  source = source.replace(anchor, `${anchor}\n\t\tasync setPermission(params) {\n\t\t\tassertOpen();\n\t\t\treturn requireSession(brandString(params.sessionId)).setPermission(params);\n\t\t},`)
  changes.push('implementation.setPermission: 已应用')
} else {
  changes.push('implementation.setPermission: 已存在')
}
if (!source.includes('.onRequest("session/permission"')) {
  const anchor = '.onRequest("session/plan", null, ({ params }) => implementation.setPlan(params))'
  if (!source.includes(anchor)) {
    console.error('补丁锚点不存在（session/permission 注册），DSH 0.3.0 的结构可能变了。')
    process.exit(1)
  }
  source = source.replace(anchor, `${anchor}.onRequest("session/permission", null, ({ params }) => implementation.setPermission(params))`)
  changes.push('session/permission 注册: 已应用')
} else {
  changes.push('session/permission 注册: 已存在')
}

// ---- user/message 回显：0.3.0 的 user/message 事件 data 就是 message 本身 ----
// 应用靠这条回显确认插话已写入会话；没有它，插话要等下一段思考开始才贴出，
// 而下一段思考往往还是模型收到插话前的旧内容，看起来就是插话后第二条才处理。
if (!source.includes('sessionUpdate: "user_message"')) {
  const anchor = '\t\tconst owner = acpRecordFor(session.header.id);\n\t\tif (owner !== void 0) {'
  if (!source.includes(anchor)) {
    console.error('补丁锚点不存在（user_message 回显），DSH 0.3.0 的结构可能变了。')
    process.exit(1)
  }
  source = source.replace(anchor, `${anchor}
\t\t\tif (event.type === "user/message") {
\t\t\t\tconst echoed = event.data?.id;
\t\t\t\tif (echoed !== undefined) void notify({ sessionId: session.header.id, update: { sessionUpdate: "user_message", messageId: echoed } });
\t\t\t\treturn;
\t\t\t}`)
  changes.push('user_message 回显: 已应用')
} else {
  changes.push('user_message 回显: 已存在')
}

// ---- CUA helper 短路径：.pnpm 深路径超过 MAX_PATH，.NET Framework 加载程序集失败 ----
{
  const dir = fs.readdirSync(pnpmRoot).find((name) => name.startsWith('@deepseek-ai+dsh-cua-window'))
  if (dir) {
    const helperLib = path.join(pnpmRoot, dir, 'node_modules', '@deepseek-ai', 'dsh-cua-windows', 'lib', 'index.js')
    if (fs.existsSync(helperLib)) {
      let src = fs.readFileSync(helperLib, 'utf8')
      if (src.includes('DSH_CUA_HELPER_PATH')) {
        changes.push('CUA helper 短路径: 已存在')
      } else {
        const anchor = 'function nativeExecutablePath(packageRoot, architecture) {\n\treturn join('
        if (!src.includes(anchor)) {
          console.error('补丁锚点不存在（CUA helper 短路径），DSH 0.3.0 的结构可能变了。')
          process.exit(1)
        }
        src = src.replace(anchor, 'function nativeExecutablePath(packageRoot, architecture) {\n\tif (process.env.DSH_CUA_HELPER_PATH) return process.env.DSH_CUA_HELPER_PATH;\n\treturn join(')
        fs.writeFileSync(helperLib, src, 'utf8')
        changes.push('CUA helper 短路径: 已应用')
      }
    }
  }
}

// ---- CUA 应用级无障碍：JS 层用窗口聚合实现 app 级 API（Windows 原生 UIA 只有窗口级） ----
{
  const dir = fs.readdirSync(pnpmRoot).find((name) => name.startsWith('@deepseek-ai+dsh-cua@'))
  if (dir) {
    const libDir = path.join(pnpmRoot, dir, 'node_modules', '@deepseek-ai', 'dsh-cua', 'lib')
    const marker = '小鲸：CUA 应用级窗口聚合'
    const aggregateCode = String.raw`		/* 小鲸：CUA 应用级窗口聚合（Windows 原生 UIA 只有窗口级） */
		if (capabilities.platform === "windows") {
			const parseElementId = (elementId) => {
				const match = /^w([^:]+)::(.+)$/su.exec(String(elementId));
				if (!match) throw new Error("Use an element id from the aggregated app accessibility tree (prefixed windowId::elementId).");
				return { windowId: match[1], elementId: match[2] };
			};
			const windowOf = (windowId) => createCuaWindow(appHandle, windowId, capabilities);
			const listWindows = async () => WindowsResult.parse(await base.call("listWindows", {}));
			let lastTreeOptions;
			const refreshWindow = async (windowId) => {
				const win = windowOf(windowId);
				await win.getAccessibilityTree(lastTreeOptions ?? {});
				return win;
			};
			app.getAccessibilityTree = async (options) => {
				lastTreeOptions = options;
				const windows = await listWindows();
				const parts = [];
				for (const item of windows) {
					try {
						const tree = await windowOf(item.windowId).getAccessibilityTree(options);
						const prefixed = tree.replace(/^(\s*-\s*)\[([^\]]+)\]/gmu, (match, lead, id) => lead + "[w" + item.windowId + "::" + id + "]");
						parts.push("# window " + item.windowId + " " + (item.title ?? "") + "\n" + prefixed);
					} catch (error) {
						parts.push("# window " + item.windowId + " " + (item.title ?? "") + "\n- (error) " + (error instanceof Error ? error.message : String(error)));
					}
				}
				return parts.join("\n");
			};
			app.listActions = async (elementId) => { const ref = parseElementId(elementId); return (await refreshWindow(ref.windowId)).listActions(ref.elementId); };
			app.performAction = async (elementId, name, argument) => { const ref = parseElementId(elementId); return (await refreshWindow(ref.windowId)).performAction(ref.elementId, name, argument); };
			app.invoke = async (elementId) => { const ref = parseElementId(elementId); return (await refreshWindow(ref.windowId)).invoke(ref.elementId); };
			app.setValue = async (elementId, value) => { const ref = parseElementId(elementId); return (await refreshWindow(ref.windowId)).setValue(ref.elementId, value); };
			app.selectText = async (elementId, text, options) => { const ref = parseElementId(elementId); return (await refreshWindow(ref.windowId)).selectText(ref.elementId, text, options); };
			const focusedWindow = async () => {
				const windows = await listWindows();
				const item = windows.find((w) => w.isOnScreen) ?? windows[0];
				if (!item) throw new Error("Application has no windows.");
				return windowOf(item.windowId);
			};
			app.typeText = async (text) => (await focusedWindow()).typeText(text);
			app.paste = async (text, options) => (await focusedWindow()).paste(text, options);
			app.pressKey = async (key, modifiers = [], options) => (await focusedWindow()).pressKey(key, modifiers, { ...(options ?? {}), useSystemInput: options?.useSystemInput ?? true });
			app.sendKeyEvent = async (key, direction, options) => (await focusedWindow()).sendKeyEvent(key, direction, { ...(options ?? {}), useSystemInput: options?.useSystemInput ?? true });
		}`
    for (const name of ['bridge.js', 'api.js']) {
      const target = path.join(libDir, name)
      if (!fs.existsSync(target)) continue
      let src = fs.readFileSync(target, 'utf8')
      if (src.includes(marker)) {
        if (src.includes('refreshWindow')) {
          changes.push(`CUA 应用级聚合(${name}): 已存在`)
          continue
        }
        // 升级旧版聚合块：补上元素操作前的窗口快照刷新。
        const oldBlock = /\/\* 小鲸：CUA 应用级窗口聚合[\s\S]*?\n\t\t\}\n\t\treturn app;/
        if (oldBlock.test(src)) {
          src = src.replace(oldBlock, aggregateCode + '\n\t\treturn app;')
          fs.writeFileSync(target, src, 'utf8')
          changes.push(`CUA 应用级聚合(${name}): 已升级`)
          continue
        }
      }
      const fromReturn = '\t\treturn {\n\t\t\t...base.surface,\n\t\t\tappHandle,'
      const toReturn = '\t\tconst app = {\n\t\t\t...base.surface,\n\t\t\tappHandle,'
      const fromEnd = '\t\t};\n\t}\n\treturn { createCuaApp };'
      const toEnd = '\t\t};\n' + aggregateCode + '\n\t\treturn app;\n\t}\n\treturn { createCuaApp };'
      if (!src.includes(fromReturn) || !src.includes(fromEnd)) {
        console.error(`补丁锚点不存在（CUA 应用级聚合 ${name}），DSH 0.3.0 的结构可能变了。`)
        process.exit(1)
      }
      src = src.replace(fromReturn, toReturn).replace(fromEnd, toEnd)
      fs.writeFileSync(target, src, 'utf8')
      changes.push(`CUA 应用级聚合(${name}): 已应用`)
    }
    const indexFile = path.join(libDir, 'index.js')
    if (fs.existsSync(indexFile)) {
      const src = fs.readFileSync(indexFile, 'utf8')
      const capFrom = 'appLevelAccessibility: capabilities.appLevelAccessibility,'
      const capTo = 'appLevelAccessibility: capabilities.appLevelAccessibility || capabilities.platform === "windows",'
      if (src.includes(capTo)) changes.push('CUA 应用级能力上报: 已存在')
      else if (src.includes(capFrom)) {
        fs.writeFileSync(indexFile, src.replace(capFrom, capTo), 'utf8')
        changes.push('CUA 应用级能力上报: 已应用')
      } else {
        console.error('补丁锚点不存在（CUA 应用级能力上报）')
        process.exit(1)
      }
    }
  }
  const winDir = fs.readdirSync(pnpmRoot).find((name) => name.startsWith('@deepseek-ai+dsh-cua-window'))
  if (winDir) {
    const winFile = path.join(pnpmRoot, winDir, 'node_modules', '@deepseek-ai', 'dsh-cua-windows', 'lib', 'index.js')
    if (fs.existsSync(winFile)) {
      let src = fs.readFileSync(winFile, 'utf8')
      const toGuide = 'const PLATFORM_GUIDANCE = "Windows: accessibility tree operations are available at window level; app-level calls aggregate the app\'s windows (element ids from the aggregated tree are prefixed windowId::elementId). Simulated mouse and keyboard input is available at window level. Supported modifiers: ctrl, alt, shift, win. control is an alias for ctrl.";'
      if (src.includes('app-level calls aggregate the app')) changes.push('CUA Windows 指引: 已存在')
      else {
        const guideStart = src.indexOf('const PLATFORM_GUIDANCE = ')
        const guideEnd = guideStart >= 0 ? src.indexOf('";', guideStart) : -1
        if (guideStart < 0 || guideEnd < 0) {
          console.error('补丁锚点不存在（CUA Windows 指引）')
          process.exit(1)
        }
        src = src.slice(0, guideStart) + toGuide + src.slice(guideEnd + 2)
        fs.writeFileSync(winFile, src, 'utf8')
        changes.push('CUA Windows 指引: 已应用')
      }
    }
  }
}

fs.writeFileSync(file, source, 'utf8')
console.log(`补丁结果（${file}）：`)
for (const line of changes) console.log(`  - ${line}`)
