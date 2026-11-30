import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as vue from 'vue'
import { parse } from 'vue/compiler-sfc'
import { screenBoundary } from '../boundary.js'
import * as deletion from '../deleteConversation.js'
import * as billDeletion from '../billDeletion.js'
import * as billTime from '../billTime.js'

// Execute the component's real submit/runAction code with isolated browser/API
// dependencies. This catches an unfinished action blocking the next message.
const source = readFileSync(new URL('./LedgerChat.vue', import.meta.url), 'utf8')
const script = parse(source).descriptor.scriptSetup.content.replace(/^import .+$/gm, '')
const bill = {
  id: 161, amount: 25, category: '餐饮', merchant: '测试餐厅', note: null,
  occurredAt: '2026-11-27 12:00:00', createdAt: '2026-11-27 12:01:00', timePrecision: 'EXACT',
}

function createChat(t, chat, stored) {
  const originalStorage = globalThis.localStorage
  const storage = new Map()
  globalThis.localStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
  }
  if (stored) storage.set('pocket-conversations-v1', JSON.stringify(stored))
  const calls = { chat: [], deleted: [], events: [] }
  const props = {
    mode: 'live', month: '2026-11', categories: ['餐饮', '交通', '购物', '娱乐', '居住', '医疗', '教育', '其他'],
    money: value => Number(value).toFixed(2), demoBills: () => [],
  }
  const dependencies = {
    computed: vue.computed, nextTick: vue.nextTick, reactive: vue.reactive, ref: vue.ref, watch: vue.watch,
    ...deletion, ...billDeletion, ...billTime, screenBoundary,
    api: {
      chat: async request => { calls.chat.push(request); return chat(request, calls.chat.length) },
      bills: async () => [{ ...bill }],
      removeConfirmed: async snapshot => { calls.deleted.push(snapshot) },
    },
    demoPlan: () => { throw new Error('Unexpected demo request') },
    resolveBillChange: () => { throw new Error('Unexpected amount-change request') },
    defineProps: () => props,
    defineEmits: () => (...args) => calls.events.push(args),
    defineExpose: () => {},
  }
  const factory = new Function(...Object.keys(dependencies), `${script}
    return {current, deletions, jobs, submit, retry, cancelDeletion, selectDeletion};`)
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

function parseFailure() {
  const error = new Error('AI 暂时无法解析，请稍后重试')
  error.code = 50002
  throw error
}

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

test('failed ordinary recording keeps its existing retry behavior', async t => {
  const component = createChat(t, parseFailure)
  await send(component, '昨天午饭25元')
  assert.equal(component.current.value.action.stage, 'parse')
  component.retry()
  await settle(component)
  assert.equal(component.calls.chat.length, 2)
  assert.equal(component.deletions.size, 0)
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
