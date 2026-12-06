import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as vue from 'vue'
import { renderToString } from 'vue/server-renderer'
import { parse } from 'vue/compiler-sfc'
import { screenBoundary } from '../boundary.js'
import * as deletion from '../deleteConversation.js'
import * as billDeletion from '../billDeletion.js'
import * as billTime from '../billTime.js'
import { resolveBillChange } from '../billChange.js'

// Execute the component's real submit/runAction code with isolated browser/API
// dependencies. This catches an unfinished action blocking the next message.
const source = readFileSync(new URL('./LedgerChat.vue', import.meta.url), 'utf8')
const descriptor = parse(source).descriptor
const script = descriptor.scriptSetup.content.replace(/^import .+$/gm, '')
const render = vue.compile(descriptor.template.content)
const bill = {
  id: 161, amount: 25, category: '餐饮', merchant: '测试餐厅', note: null,
  occurredAt: '2026-11-27 12:00:00', createdAt: '2026-11-27 12:01:00', timePrecision: 'EXACT',
}

function createChat(t, chat, stored, rows = [bill], deleteFilter = parseFailure) {
  const originalStorage = globalThis.localStorage
  const storage = new Map()
  globalThis.localStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
  }
  if (stored) storage.set('pocket-conversations-v1', JSON.stringify(stored))
  const calls = { chat: [], deleteFilter: [], deleted: [], updated: [], events: [] }
  const props = {
    mode: 'live', month: '2026-11', categories: ['餐饮', '交通', '购物', '娱乐', '居住', '医疗', '教育', '其他'],
    money: value => Number(value).toFixed(2), demoBills: () => [],
  }
  const dependencies = {
    computed: vue.computed, nextTick: vue.nextTick, reactive: vue.reactive, ref: vue.ref, watch: vue.watch,
    ...deletion, ...billDeletion, ...billTime, screenBoundary,
    api: {
      chat: async request => { calls.chat.push(request); return chat(request, calls.chat.length) },
      deleteFilter: async (text, context) => { calls.deleteFilter.push({ text, context }); return deleteFilter(text, context) },
      bills: async () => rows.map(row => ({ ...row })),
      removeConfirmed: async snapshot => { calls.deleted.push(snapshot) },
      updateAmount: async (id, amount) => { calls.updated.push({ id, amount }) },
    },
    demoPlan: () => { throw new Error('Unexpected demo request') },
    resolveBillChange,
    defineProps: () => props,
    defineEmits: () => (...args) => calls.events.push(args),
    defineExpose: () => {},
  }
  const factory = new Function(...Object.keys(dependencies), `${script}
    return {current, deletions, jobs, submit, retry, cancelDeletion, selectDeletion, cancelParsing, cancelPending,
      view: {...props, current, visibleHistory, historyOpen, jobs, deletion, transcript, input, storageError,
        newChat, select, deleteChat, submit, retry, upload, confirmReceipt, complete,
        cancelDeletion, selectDeletion, confirmDeletion, displayBillTime, cancelParsing, cancelPending}};`)
  const scope = vue.effectScope()
  const component = scope.run(() => factory(...Object.values(dependencies)))
  t.after(async () => {
    scope.stop()
    await vue.nextTick()
    if (originalStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = originalStorage
  })
  return { ...component, calls }
}

async function settle(component) {
  for (let step = 0; step < 40; step++) {
    await Promise.resolve()
    await vue.nextTick()
    if (!component.jobs.size) return
  }
  assert.fail('The chat request did not settle')
}

async function send(component, text) {
  component.current.value.input = text
  component.submit()
  await settle(component)
}

async function renderChat(component) {
  const app = vue.createSSRApp({ setup: () => component.view, render })
  for (const name of ['Plus', 'Trash2', 'Send', 'Upload']) app.component(name, { render: () => vue.h('svg') })
  return renderToString(app)
}

test('ordinal deletion sends the displayed bill order and requires confirmation of the real id', async t => {
  const rows = [90, 42, 17, 8].map(id => ({ ...bill, id }))
  const component = createChat(t, () => ({ kind: 'QUERY', query: {
    action: 'list', start: '2026-11-27', end: '2026-11-27',
  } }), undefined, rows, text => ({
    deleteRequested: true, useReference: true, targetBillId: text.includes('倒数') ? 17 : 42,
  }))
  await send(component, '列出11月27号的账单')
  await send(component, '删除第二笔')
  const { context } = component.calls.deleteFilter[0]
  assert.deepEqual(context.map(row => row.id), [90, 42, 17, 8])
  assert.deepEqual(Object.keys(context[0]), ['id', 'amount', 'category', 'merchant', 'occurredAt', 'note'])
  assert.equal(component.deletions.get(component.current.value.id).selectedId, '42')
  await send(component, '倒数第二笔')
  assert.equal(component.deletions.get(component.current.value.id).selectedId, '17')
  assert.equal(component.calls.deleted.length, 0)
  await send(component, '确认删除')
  assert.deepEqual(component.calls.deleted.map(row => row.id), [17])
})

test('an AI target inconsistent with the displayed ordinal never reaches confirmation', async t => {
  const component = createChat(t, parseFailure, undefined, [bill, { ...bill, id: 42 }],
    () => ({ deleteRequested: true, useReference: true, targetBillId: 161 }))
  component.current.value.deletionReference = ['161', '42']
  await send(component, '删第二笔')
  assert.equal(component.deletions.get(component.current.value.id).phase, 'WAITING_TARGET')
  await send(component, '确认删除')
  assert.equal(component.calls.deleted.length, 0)
})

test('only 20 displayed bills are sent; a truncated list cannot resolve a reverse ordinal', async t => {
  const rows = Array.from({ length: 21 }, (_, index) => ({ ...bill, id: index + 1 }))
  const component = createChat(t, parseFailure, undefined, rows,
    () => ({ deleteRequested: true, useReference: true, targetBillId: 1 }))
  component.current.value.deletionReference = rows.map(row => String(row.id))
  await send(component, '删除倒数第二笔')
  assert.match(component.current.value.messages.at(-1).content, /账单太多/)
  assert.equal(component.calls.deleteFilter.length, 0)
  await send(component, '删除上一笔')
  assert.equal(component.calls.deleteFilter[0].context.length, 20)
  assert.equal(component.deletions.get(component.current.value.id).selectedId, '1')
  assert.equal(component.calls.deleted.length, 0)
})

function parseFailure() {
  const error = new Error('AI 暂时无法解析，请稍后重试')
  error.code = 50002
  throw error
}

test('a standalone number asks whether it is an amount or bill id without starting an action', async t => {
  const component = createChat(t, parseFailure)
  await send(component, '162')
  const session = component.current.value
  assert.match(session.messages.at(-1).content, /162.*金额.*编号/)
  assert.ok(!session.action)
  assert.ok(!session.error)
  assert.equal(component.calls.chat.length, 0)
  assert.equal(component.calls.deleted.length, 0)
  assert.equal(component.deletions.size, 0)
})

test('a bare delete command retains the intent and a supplied id opens the confirmation card', async t => {
  const component = createChat(t, parseFailure, undefined, [{ ...bill, id: 162 }])
  await send(component, '删')
  assert.equal(component.current.value.messages.at(-1).content, '请补充账单的金额、日期、类别、商户或编号。')
  assert.equal(component.deletions.get(component.current.value.id).phase, 'WAITING_TARGET')
  await send(component, '编号162')
  const state = component.deletions.get(component.current.value.id)
  assert.equal(state.phase, 'AWAITING_CONFIRM')
  assert.equal(state.selectedId, '162')
  assert.equal(component.calls.chat.length, 0)
  assert.equal(component.calls.deleted.length, 0)
})

test('a bill id followed by a bare delete command uses the id that was just explicitly supplied', async t => {
  const component = createChat(t, parseFailure, undefined, [{ ...bill, id: 162 }])
  await send(component, '编号162')
  assert.match(component.current.value.messages.at(-1).content, /#162.*查看.*修改.*删除/)
  await send(component, '删')
  const state = component.deletions.get(component.current.value.id)
  assert.equal(state.phase, 'AWAITING_CONFIRM')
  assert.equal(state.selectedId, '162')
  assert.equal(component.calls.chat.length, 0)
  assert.equal(component.calls.deleted.length, 0)
})

test('an explicitly mentioned bill overrides a previous multi-bill query when changing its amount', async t => {
  const component = createChat(t, () => ({ kind: 'QUERY', query: {
    action: 'list', start: '2026-11-27', end: '2026-11-27',
  } }), undefined, [{ ...bill, id: 162, amount: 100 }, { ...bill, id: 163, amount: 100 }])
  await send(component, '11月27号的账单')
  assert.deepEqual(component.current.value.billReference, ['162', '163'])
  await send(component, '编号162')
  await send(component, '那笔改成40元')
  assert.deepEqual(component.calls.updated, [{ id: 162, amount: 40 }])
  assert.match(component.current.value.messages.at(-1).content, /已更正原账单 #162/)
  assert.equal(component.current.value.error, '')
  assert.equal(component.calls.chat.length, 1, 'Only the initial query needs AI parsing')
  assert.equal(component.calls.deleted.length, 0)
})

test('a missing explicitly mentioned bill never falls back to an older selected bill', async t => {
  const component = createChat(t, parseFailure)
  component.current.value.billReference = ['161']
  await send(component, '编号999')
  await send(component, '那笔改成40元')
  assert.deepEqual(component.calls.updated, [])
  assert.match(component.current.value.messages.at(-1).content, /没有找到/)
  assert.equal(component.calls.chat.length, 0)
})

test('an invalid replacement id clears the previous target instead of modifying that older bill', async t => {
  const component = createChat(t, parseFailure)
  component.current.value.billReference = ['161']
  await send(component, '编号0')
  assert.match(component.current.value.messages.at(-1).content, /账单编号无效/)
  await send(component, '那笔改成40元')
  assert.deepEqual(component.calls.updated, [])
  assert.match(component.current.value.messages.at(-1).content, /没有找到/)
})

test('repeating delete after the confirmation card preserves the card without another model request', async t => {
  const component = createChat(t, parseFailure, undefined, [{ ...bill, id: 162 }])
  await send(component, '删')
  await send(component, '编号162')
  await send(component, '删')
  const state = component.deletions.get(component.current.value.id)
  assert.equal(state.phase, 'AWAITING_CONFIRM')
  assert.equal(state.selectedId, '162')
  assert.equal(component.calls.chat.length, 0)
  assert.equal(component.calls.deleted.length, 0)
  assert.match(component.current.value.messages.at(-1).content, /确认删除/)
  await send(component, '确认删除')
  assert.equal(component.calls.deleted.length, 1)
  assert.equal(component.calls.deleted[0].id, 162)
})

test('an intervening message expires a mentioned id instead of silently targeting it later', async t => {
  const component = createChat(t, () => ({ kind: 'CLARIFY', message: '请补充消费信息。', pending: null }))
  await send(component, '编号162')
  await send(component, '换个话题')
  await send(component, '删')
  const state = component.deletions.get(component.current.value.id)
  assert.equal(state.phase, 'WAITING_TARGET')
  assert.ok(!state.filter.billId)
  assert.equal(component.calls.chat.length, 1)
  assert.equal(component.calls.deleted.length, 0)
})

test('a mentioned id in old chat text does not restore a deletion target after reload', async t => {
  const component = createChat(t, parseFailure, {
    conversations: [{ id: 'old-chat', mode: 'live', input: '', messages: [
      { role: 'user', content: '编号162' },
      { role: 'assistant', content: '账单 #162，你想查看、修改还是删除？' },
    ], pending: null }],
    selected: { live: 'old-chat' },
  })
  await send(component, '删')
  const state = component.deletions.get(component.current.value.id)
  assert.equal(state.phase, 'WAITING_TARGET')
  assert.ok(!state.filter.billId)
  assert.equal(component.calls.chat.length, 0)
  assert.equal(component.calls.deleted.length, 0)
})

test('after asking for a single id a bare number identifies the bill but does not authorize deletion', async t => {
  const component = createChat(t, parseFailure)
  await send(component, '编号161和编号162')
  assert.equal(component.current.value.messages.at(-1).content, '请一次指定一个账单编号。')
  await send(component, '161')
  assert.match(component.current.value.messages.at(-1).content, /#161.*查看.*修改.*删除/)
  assert.ok(!component.current.value.action)
  assert.equal(component.calls.chat.length, 0)
  assert.equal(component.calls.deleted.length, 0)
  assert.equal(component.deletions.size, 0)
})

test('a multi-id deletion keeps the task so a single bare id reaches confirmation without AI parsing', async t => {
  const component = createChat(t, parseFailure)
  await send(component, '删除编号161和编号162中的一笔')
  assert.equal(component.current.value.messages.at(-1).content, '请一次指定一个账单编号。')
  await send(component, '161')
  assert.equal(component.deletions.get(component.current.value.id).phase, 'AWAITING_CONFIRM')
  assert.equal(component.calls.chat.length, 0)
  assert.equal(component.calls.deleted.length, 0)
  await send(component, '是')
  assert.equal(component.calls.deleted.length, 1)
  assert.equal(component.calls.deleted[0].id, 161)
})

test('a number still reaches the parser when a recording draft is waiting for its amount', async t => {
  const draft = { amount: null, category: '餐饮', occurredAt: '2026-11-30 00:00:00' }
  const component = createChat(t, () => ({ kind: 'CLARIFY', message: '还需要商户信息。',
    pending: { source: 'TEXT', draft: { ...draft, amount: 162 }, query: null } }))
  component.current.value.pending = { source: 'TEXT', draft, query: null }
  await send(component, '162')
  assert.equal(component.calls.chat.length, 1)
  assert.equal(component.calls.chat[0].text, '162')
  assert.equal(component.current.value.pending.draft.amount, 162)
  assert.equal(component.deletions.size, 0)
  assert.equal(component.calls.deleted.length, 0)
})

test('failed deletion parsing releases the action and asks for more details', async t => {
  const component = createChat(t, parseFailure)
  await send(component, '删除161')
  const session = component.current.value
  assert.equal(session.action, null, 'A failed deletion must not keep the input disabled')
  assert.equal(component.deletions.get(session.id).phase, 'WAITING_TARGET')
  assert.match(session.messages.at(-1).content, /补充.*编号.*金额.*日期/)
  assert.equal(component.calls.deleted.length, 0)
})

test('after a parsing failure a bare bill number can reach the original confirmation card', async t => {
  const component = createChat(t, parseFailure)
  await send(component, '删除161')
  await send(component, '161')
  const state = component.deletions.get(component.current.value.id)
  assert.equal(state.phase, 'AWAITING_CONFIRM')
  assert.equal(state.selectedId, '161')
  assert.equal(state.matches[0].id, 161)
  assert.equal(component.calls.chat.length, 1, 'A supplied bill number does not need another AI parse')
  assert.equal(component.calls.deleted.length, 0)
  await send(component, '是')
  assert.equal(component.calls.deleted.length, 1)
  assert.equal(component.calls.deleted[0].id, 161)
  assert.equal(component.deletions.has(component.current.value.id), false)
})

test('a new amount/date message replaces the failed request and keeps the deletion context', async t => {
  const component = createChat(t, (request, count) => {
    if (count === 1) return parseFailure()
    return { kind: 'DELETE', deletion: {
      deleteRequested: true, amount: 25, start: '2026-11-27', end: '2026-11-27', useReference: false,
    } }
  })
  await send(component, '删除161')
  await send(component, '2026-11-27的25元那笔')
  assert.equal(component.calls.chat.length, 2)
  assert.equal(component.calls.chat[1].text, '2026-11-27的25元那笔')
  assert.equal(component.calls.chat[1].deleteContext.operation, 'DELETE')
  assert.equal(component.deletions.get(component.current.value.id).phase, 'AWAITING_CONFIRM')
  assert.equal(component.calls.deleted.length, 0)
})

test('failed ordinary parsing releases input while keeping retry optional', async t => {
  const component = createChat(t, parseFailure)
  await send(component, '昨天午饭25元')
  assert.equal(component.current.value.action, null)
  assert.equal(component.jobs.size, 0)
  assert.equal(component.current.value.retryableParse.request.text, '昨天午饭25元')
  component.retry()
  await settle(component)
  assert.equal(component.calls.chat.length, 2)
  assert.equal(component.current.value.action, null)
  assert.equal(component.deletions.size, 0)
})

test('a new message after parsing fails replaces the failed request and removes its retry', async t => {
  const component = createChat(t, (request, count) => {
    if (count === 1) return parseFailure()
    return { kind: 'CLARIFY', message: '请补充金额。', pending: null }
  })
  await send(component, '昨天午饭25元')
  await send(component, '重新说，昨天坐公交')
  assert.equal(component.calls.chat.length, 2)
  assert.equal(component.calls.chat[1].text, '重新说，昨天坐公交')
  assert.equal(component.current.value.retryableParse, null)
  assert.equal(component.current.value.error, '')
  component.retry()
  await settle(component)
  assert.equal(component.calls.chat.length, 2, 'The old failed request must not be replayed after new input')
})

test('cancel after a parsing failure clears the failed request without another model call', async t => {
  const component = createChat(t, parseFailure)
  await send(component, '昨天午饭25元')
  await send(component, '取消')
  assert.match(component.current.value.messages.at(-1).content, /已取消本次解析/)
  assert.equal(component.current.value.retryableParse, null)
  assert.equal(component.current.value.action, null)
  assert.equal(component.current.value.error, '')
  assert.equal(component.calls.chat.length, 1)
  component.retry()
  await settle(component)
  assert.equal(component.calls.chat.length, 1)
})

test('the rendered chat enables input and offers both retry and cancellation after an error', async t => {
  const component = createChat(t, parseFailure)
  await send(component, '昨天午饭25元')
  component.current.value.input = '重新描述消费'
  const html = await renderChat(component)
  const inputTag = html.match(/<input\b[^>]*aria-label="AI 输入"[^>]*>/)?.[0]
  const sendTag = html.match(/<button\b[^>]*aria-label="发送"[^>]*>/)?.[0]
  assert.ok(inputTag)
  assert.ok(sendTag)
  assert.doesNotMatch(inputTag, /\bdisabled(?:[=\s>])/)
  assert.doesNotMatch(sendTag, /\bdisabled(?:[=\s>])/)
  assert.match(html, />重试解析<\/button>/)
  assert.match(html, />取消本次解析<\/button>/)
  component.cancelParsing()
  const cancelled = await renderChat(component)
  assert.doesNotMatch(cancelled, />重试解析<\/button>/)
  assert.equal(component.current.value.error, '')
})

test('cancelling a draft after parsing fails cannot restore that draft through retry', async t => {
  const component = createChat(t, parseFailure)
  component.current.value.pending = { source: 'TEXT', draft: { amount: null, category: '餐饮' } }
  await send(component, '昨天午饭25元')
  component.cancelPending()
  assert.equal(component.current.value.pending, null)
  assert.equal(component.current.value.retryableParse, null)
  assert.equal(component.current.value.error, '')
  component.retry()
  await settle(component)
  assert.equal(component.calls.chat.length, 1)
})

test('a failed deletion can be retried with its current revision and still requires confirmation', async t => {
  const component = createChat(t, (request, count) => {
    if (count === 1) return parseFailure()
    return { kind: 'DELETE', deletion: { deleteRequested: true, billId: '161' } }
  })
  await send(component, '删除编号161')
  component.retry()
  await settle(component)
  assert.equal(component.calls.chat.length, 2)
  assert.equal(component.deletions.get(component.current.value.id).phase, 'AWAITING_CONFIRM')
  assert.equal(component.calls.deleted.length, 0)
  await send(component, '是')
  assert.equal(component.calls.deleted.length, 1)
})

test('cancelling a failed deletion discards the optional retry', async t => {
  const component = createChat(t, parseFailure)
  await send(component, '删除编号161')
  component.cancelParsing()
  assert.equal(component.deletions.size, 0)
  assert.equal(component.current.value.retryableParse, null)
  assert.equal(component.current.value.error, '')
  component.retry()
  await settle(component)
  assert.equal(component.calls.chat.length, 1)
  assert.equal(component.calls.deleted.length, 0)
})

test('a cancelled in-flight deletion cannot restore an action or confirmation card', async t => {
  let rejectRequest
  const component = createChat(t, () => new Promise((resolve, reject) => { rejectRequest = reject }))
  component.current.value.input = '删除161'
  component.submit()
  component.cancelDeletion(component.current.value)
  rejectRequest(new Error('Late parsing failure'))
  await settle(component)
  assert.equal(component.current.value.action, null)
  assert.equal(component.deletions.size, 0)
  assert.equal(component.current.value.messages.at(-1).content, '已取消删除。')
  assert.equal(component.calls.deleted.length, 0)
})

test('reopening a chat discards a persisted deletion parse without restoring delete authorization', t => {
  const component = createChat(t, parseFailure, {
    conversations: [{ id: 'old-chat', mode: 'live', input: '', messages: [], pending: null,
      action: { stage: 'parse', request: { text: '删除161', deleteContext: { operation: 'DELETE', filter: {} } } },
    }],
    selected: { live: 'old-chat' },
  })
  assert.equal(component.current.value.action, null, 'A stale parse must not lock the input after reload')
  assert.equal(component.deletions.size, 0)
  assert.equal(component.calls.deleted.length, 0)
})

test('reopening an old ordinary parse unlocks input and makes the old request optional', async t => {
  const component = createChat(t, () => ({ kind: 'CLARIFY', message: '请补充日期。', pending: null }), {
    conversations: [{ id: 'old-chat', mode: 'live', input: '', messages: [], pending: null,
      error: 'AI 暂时无法解析，请稍后重试',
      action: { stage: 'parse', request: { text: '午饭25元', history: [], pending: null } },
    }],
    selected: { live: 'old-chat' },
  })
  assert.equal(component.current.value.action, null)
  assert.equal(component.current.value.retryableParse.request.text, '午饭25元')
  assert.equal(component.calls.chat.length, 0, 'Reload must not automatically retry the old request')
  await send(component, '重新说，今天打车')
  assert.equal(component.calls.chat[0].text, '重新说，今天打车')
  assert.equal(component.current.value.retryableParse, null)
})

test('reopening a failed deletion parse cannot restore its retry or authorization', t => {
  const component = createChat(t, parseFailure, {
    conversations: [{ id: 'old-chat', mode: 'live', input: '', messages: [], pending: null,
      action: null, error: 'AI 暂时无法解析，请稍后重试',
      retryableParse: { stage: 'parse', request: { text: '删除161', deleteContext: { operation: 'DELETE', filter: {} } } },
    }],
    selected: { live: 'old-chat' },
  })
  assert.equal(component.current.value.action, null)
  assert.equal(component.current.value.retryableParse, null)
  assert.equal(component.current.value.error, '')
  assert.equal(component.deletions.size, 0)
  component.retry()
  assert.equal(component.calls.chat.length, 0)
  assert.equal(component.calls.deleted.length, 0)
})
