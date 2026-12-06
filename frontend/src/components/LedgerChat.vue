<script setup>
import { computed, nextTick, reactive, ref, watch } from 'vue'
import { Send, Upload, Trash2, Plus } from 'lucide-vue-next'
import { api } from '../api'
import { screenBoundary } from '../boundary'
import { demoPlan } from '../chatDemo'
import { resolveBillChange } from '../billChange'
import { billSnapshotMatches, deletionReferencePosition, isDeleteRequest, isBareDeleteRequest, matchBillsForDeletion } from '../billDeletion'
import { confirmation, cancellation, rejection, switchingTask, explicitBillId, mergeDeletionFilter } from '../deleteConversation.js'
import { displayBillTime, normalizeTime, shanghaiTime } from '../billTime'

const props = defineProps({
  mode: String, month: String, categories: Array, money: Function, demoBills: Function, saveDemo: Function,
})
const emit = defineEmits(['recorded'])
const key = 'pocket-conversations-v1'
let stored
try { stored = JSON.parse(localStorage.getItem(key)) } catch { stored = null }
const conversations = ref(Array.isArray(stored?.conversations) ? stored.conversations : [])
// 刷新后没有正在执行的解析；旧普通请求只可手动重试，删除任务不能恢复授权。
for (const session of conversations.value) {
  if (session.action?.stage === 'parse') {
    session.retryableParse = session.action
    session.action = null
  }
  if (session.retryableParse?.request?.deleteContext) {
    session.retryableParse = null
    session.error = ''
  }
}
const selected = ref(stored?.selected || {})
const storageError = ref('')
const jobs = reactive(new Set())
const historyOpen = ref(false)
const chatDeleteDialog = ref(null)
const chatToDelete = ref(null)
const deletions = reactive(new Map())
// 只记住本次会话正在追问编号，不把这项追问当作删除授权。
const awaitingBillIds = new Set()
// 仅记住本会话刚由用户明确给出的编号，供紧接着的一轮选择操作。
const mentionedBillIds = new Map()
let deletionRevision = 0
const deletion = computed(() => deletions.get(current.value?.id))
const input = ref(null)
const transcript = ref(null)
const current = computed(() => conversations.value.find(item => item.id === selected.value[props.mode]))
const visibleHistory = computed(() => conversations.value.filter(item => item.mode === props.mode))

function persist() {
  try {
    localStorage.setItem(key, JSON.stringify({ conversations: conversations.value, selected: selected.value }))
    storageError.value = ''
  } catch {
    storageError.value = '浏览器存储不可用，刷新页面可能丢失会话。'
  }
}

function newChat() {
  const id = crypto.randomUUID()
  conversations.value.unshift({ id, mode: props.mode, messages: [], pending: null, input: '' })
  select(id)
}

function select(id) {
  selected.value[props.mode] = id
  historyOpen.value = false
}

function askToDeleteChat(session) {
  if (jobs.has(session.id) || !chatDeleteDialog.value || chatDeleteDialog.value.open) return
  chatToDelete.value = session
  chatDeleteDialog.value.showModal()
}

function confirmChatDelete() {
  const session = chatToDelete.value
  if (!session || session.mode !== props.mode || jobs.has(session.id)) return
  chatDeleteDialog.value.close()
  deleteChat(session)
  focus()
}

function deleteChat(session) {
  deletions.delete(session.id)
  awaitingBillIds.delete(session.id)
  mentionedBillIds.delete(session.id)
  conversations.value = conversations.value.filter(item => item.id !== session.id)
  if (current.value) return
  if (visibleHistory.value.length) select(visibleHistory.value[0].id)
  else newChat()
}

watch(() => props.mode, () => {
  if (chatDeleteDialog.value?.open) chatDeleteDialog.value.close()
  if (current.value) return
  if (visibleHistory.value.length) select(visibleHistory.value[0].id)
  else newChat()
}, { immediate: true })

watch([conversations, selected], persist, { deep: true })
watch(() => [current.value?.id, current.value?.messages.length], async () => {
  await nextTick()
  if (transcript.value) transcript.value.scrollTop = transcript.value.scrollHeight
})

async function focus() {
  await nextTick()
  input.value?.focus()
}
defineExpose({ focus })

function addMessage(session, role, content, kind) {
  session.messages.push(kind ? { role, content, kind } : { role, content })
}

function saveAction(session, draft, query) {
  session.action = {
    stage: 'save', actionId: crypto.randomUUID(), query,
    bill: {
      amount: draft.amount, category: draft.category, occurredAt: draft.occurredAt, timePrecision: draft.timePrecision,
      merchant: draft.merchant || null, note: draft.note || null,
    },
  }
}

function complete(draft) {
  if (!draft || !(draft.amount > 0) || draft.amount > 9999999999.99
      || !/^\d+(?:\.\d{1,2}0*)?$/.test(String(draft.amount))
      || !props.categories.includes(draft.category)) return false
  const time = draft.occurredAt
  if (!time || !/^\d{4}-\d{2}-\d{2} [0-2]\d:[0-5]\d:[0-5]\d$/.test(time)
      || time.startsWith('0000') || Number(time.slice(11, 13)) > 23) return false
  const date = new Date(time.slice(0, 10))
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === time.slice(0, 10)
}

async function allBills(query = {}) {
  const size = 50
  const bills = new Map()
  for (let page = 1; ; page++) {
    const batch = await api.bills({ ...query, page, size })
    const count = bills.size
    for (const bill of batch) bills.set(bill.id, bill)
    if (batch.length < size || bills.size === count) return [...bills.values()]
  }
}

async function queryLedger(session, spec) {
  const demo = session.mode === 'demo'
  const { start, end, category, keyword, aggregate = 'sum' } = spec
  const label = `${demo ? '演示账本 · ' : ''}${start} 至 ${end} · ${category || '全部分类'}`
  const rows = demo ? props.demoBills() : await allBills({ category, keyword })
  const selected = rows.filter(bill => {
    const date = bill.occurredAt?.slice(0, 10)
    return date >= start && date <= end && (!category || bill.category === category)
      && (!keyword || !demo || `${bill.merchant || ''}${bill.note || ''}`.includes(keyword))
  })
  session.billReference = selected.map(b => String(b.id))
  session.deletionReference = spec.action === 'list' ? session.billReference.slice() : []
  if (spec.action === 'list') {
    const lines = selected.map(bill => `#${bill.id} · ${bill.occurredAt.slice(0, 10)} · ${bill.merchant || bill.category} · ¥${props.money(bill.amount)}`)
    return [`${label}，共 ${selected.length} 笔`, ...lines].join('\n')
  }
  if (aggregate === 'count') return `${label}\n账单数量：${selected.length} 笔`
  const amounts = selected.map(bill => Math.round(bill.amount * 100))
  const sum = amounts.reduce((total, value) => total + value, 0)
  const cents = aggregate === 'max' ? amounts.reduce((max, value) => Math.max(max, value), 0)
    : aggregate === 'avg' ? sum / amounts.length : sum
  return `${label}\n${{ sum: '支出合计', max: '最大单笔', avg: '平均消费' }[aggregate] || '支出合计'}：${selected.length ? '¥' + props.money(cents / 100) : '¥0.00'}`
}

async function changeBill(session, text) {
  const rows = session.mode === 'demo' ? props.demoBills() : await allBills()
  const change = resolveBillChange(rows, session, text)
  if (change.error || change.deleting) {
    addMessage(session, 'assistant', change.error || '请单独发送删除请求，找到账单后再确认删除。')
    return
  }
  const { bill, amount } = change
  const oldAmount = bill.amount
  if (session.mode === 'demo') {
    bill.amount = amount
    localStorage.setItem('pocket-bills', JSON.stringify(rows))
  } else await api.updateAmount(bill.id, amount)
  session.billReference = [String(bill.id)]
  session.deletionReference = session.billReference.slice()
  addMessage(session, 'assistant', `已更正原账单 #${bill.id}：¥${props.money(oldAmount)} → ¥${props.money(amount)}，没有新增账单。`)
  emit('recorded', session.mode, { type: 'updated', month: bill.occurredAt?.slice(0, 7) })
}

function waitingDeletion(session, filter = {}) {
  const state = {
    phase: 'WAITING_TARGET', filter, matches: [], selectedId: null,
    revision: ++deletionRevision, askedId: true,
  }
  deletions.set(session.id, state)
  return deletions.get(session.id)
}

function activeDeletion(session, revision) {
  return conversations.value.includes(session) && deletions.get(session.id)?.revision === revision
}

async function prepareDeletion(session, text, plan, revision) {
  const previous = deletions.get(session.id)
  if (revision != null && !activeDeletion(session, revision)) return
  const result = mergeDeletionFilter(text, plan, previous?.filter, previous?.askedId, session.mode === 'demo')
  const state = waitingDeletion(session, result.filter || previous?.filter)
  if (result.error) {
    addMessage(session, 'assistant', result.error)
    return
  }
  let matched
  try {
    matched = await readDeletion(session, state, text)
  } catch (error) {
    if (!activeDeletion(session, state.revision)) return
    throw error
  }
  if (!activeDeletion(session, state.revision)) return
  if (matched.filter) state.filter = matched.filter
  if (matched.message) {
    addMessage(session, 'assistant', matched.message)
    return
  }
  showDeletionMatches(state, matched.matches)
}

function showDeletionMatches(state, matches) {
  state.matches = matches
  state.selectedId = matches.length === 1 ? String(matches[0].id) : null
  state.phase = state.selectedId ? 'AWAITING_CONFIRM' : 'SELECTING'
}

async function prepareReferenceDeletion(session, action, ids) {
  const { text } = action.request
  const finish = () => {
    if (session.action !== action || !activeDeletion(session, action.revision)) return false
    session.action = null
    return true
  }
  const clarify = (message = '请先让小账列出账单明细，或直接提供账单编号、金额或日期。') => {
    if (finish()) addMessage(session, 'assistant', message)
  }
  const position = deletionReferencePosition(text, ids.length)
  if (!ids.length || position < 0) return clarify()
  if (position >= 20 || (ids.length > 20 && /倒数|最后一笔/.test(text))) {
    return clarify('账单太多，无法用这个序号定位。请缩小查询范围，或直接输入账单编号。')
  }
  const rows = session.mode === 'demo' ? props.demoBills() : await allBills()
  if (session.action !== action || !activeDeletion(session, action.revision)) return
  const byId = new Map(rows.map(row => [String(row.id), row]))
  const contextRows = ids.slice(0, 20).map(id => byId.get(String(id)))
  if (contextRows.some(row => !row)) return clarify('上次展示的账单已变化，请重新查询明细或输入账单编号。')
  const billContext = contextRows.map(({ id, amount, category, merchant, occurredAt, note }) =>
    ({ id, amount, category, merchant: merchant ?? null, occurredAt, note: note ?? null }))
  const targetId = String(billContext[position].id)
  const plan = session.mode === 'demo'
    ? { deleteRequested: true, useReference: true, targetBillId: targetId }
    : await api.deleteFilter(isDeleteRequest(text) ? text : '删除' + text, billContext)
  if (!plan?.deleteRequested || !plan.useReference || String(plan.targetBillId) !== targetId) {
    return clarify('没有明确识别出你指的是哪一笔，请补充账单编号或重新查询明细。')
  }
  const matched = matchBillsForDeletion(rows, [], text, { ...plan, billId: targetId, useReference: false }, props.categories)
  if (!finish()) return
  if (matched.message) {
    addMessage(session, 'assistant', matched.message)
    return
  }
  const state = deletions.get(session.id)
  state.referenceIds = ids.slice()
  showDeletionMatches(state, matched.matches)
}

async function readDeletion(session, state, text = '') {
  const rows = session.mode === 'demo' ? props.demoBills() : await allBills()
  return matchBillsForDeletion(rows, session.billReference || [], text, state.filter, props.categories)
}

function cancelDeletion(session = current.value) {
  if (deletions.get(session.id)?.phase === 'SUBMITTING') return
  deletions.delete(session.id)
  mentionedBillIds.delete(session.id)
  if (session.action?.stage === 'parse' && session.action.request.deleteContext) session.action = null
  if (session.retryableParse?.request.deleteContext) session.retryableParse = null
  session.error = ''
  addMessage(session, 'assistant', '已取消删除。')
}

function selectDeletion(id) {
  const state = deletion.value
  if (!state || jobs.has(current.value.id)) return
  state.selectedId = String(id)
  state.phase = 'AWAITING_CONFIRM'
}

async function refreshFailedDeletion(session, state, bill, uncertain) {
  if (!activeDeletion(session, state.revision)) return
  // 核对原编号，不能因筛选条件变化而自动换成另一笔。
  const rows = session.mode === 'demo' ? props.demoBills() : await allBills()
  if (!activeDeletion(session, state.revision)) return
  const currentBill = rows.find(row => String(row.id) === String(bill.id))
  if (!currentBill) {
    deletions.delete(session.id)
    session.billReference = (session.billReference || []).filter(id => id !== String(bill.id))
    session.deletionReference = []
    addMessage(session, 'assistant', uncertain
      ? '该账单当前已不存在，无法判断上次请求是否完成。' : '该账单已不存在，请重新指定目标。')
    emit('recorded', session.mode, { type: 'deleted', month: bill.occurredAt?.slice(0, 7) })
    return
  }
  state.matches = [{ ...currentBill }]
  state.selectedId = String(currentBill.id)
  state.phase = 'AWAITING_CONFIRM'
  state.revision = ++deletionRevision
  addMessage(session, 'assistant', billSnapshotMatches(bill, currentBill)
    ? '未确认删除完成，账单仍在。请核对后再次确认。'
    : '账单已变化，已重新展示最新内容，请再次确认。')
}

function confirmDeletion(session = current.value) {
  const state = deletions.get(session.id)
  if (jobs.has(session.id) || state?.phase !== 'AWAITING_CONFIRM') return
  const bill = state.matches.find(candidate => String(candidate.id) === state.selectedId)
  if (!bill) return
  state.phase = 'SUBMITTING'
  const revision = state.revision
  run(session, async () => {
    try {
      if (session.mode === 'demo') {
        const rows = props.demoBills()
        if (!billSnapshotMatches(bill, rows.find(row => String(row.id) === String(bill.id)))) {
          const error = new Error('账单已变化或不存在')
          error.code = 40901
          throw error
        }
        localStorage.setItem('pocket-bills', JSON.stringify(rows.filter(row => String(row.id) !== String(bill.id))))
      } else await api.removeConfirmed(bill)
      if (!activeDeletion(session, revision)) return
      deletions.delete(session.id)
      session.billReference = (session.billReference || []).filter(id => id !== String(bill.id))
      session.deletionReference = []
      addMessage(session, 'assistant', `已删除账单 #${bill.id}：${displayBillTime(bill)} · ¥${props.money(bill.amount)}。`)
      emit('recorded', session.mode, { type: 'deleted', month: bill.occurredAt?.slice(0, 7) })
    } catch (error) {
      if (!activeDeletion(session, revision)) return
      state.phase = 'WAITING_TARGET'
      state.selectedId = null
      state.matches = []
      if (error.code === 40901 || !error.code) {
        await refreshFailedDeletion(session, state, bill, error.code !== 40901)
      } else {
        throw error
      }
    }
  })
}

async function runAction(session) {
  if (session.action?.stage === 'parse') {
    const action = session.action
    const { request, month } = action
    if (request.referenceIds) {
      await prepareReferenceDeletion(session, action, request.referenceIds)
      return
    }
    const apiRequest = {
      text: request.text, history: request.history, deleteContext: request.deleteContext,
      pending: request.pending ? {
        ...request.pending,
        draft: request.pending.draft
          ? Object.fromEntries(Object.entries(request.pending.draft).filter(([key]) => key !== 'timePrecision')) : null,
      } : null,
    }
    let plan
    try {
      plan = session.mode === 'demo' ? demoPlan(request, props.categories, month) : await api.chat(apiRequest)
    } catch (error) {
      if (session.action !== action || !conversations.value.includes(session)) return
      throw error
    }
    if (session.action !== action || !conversations.value.includes(session)) return
    if (request.deleteContext && !activeDeletion(session, action.revision)) {
      session.action = null
      return
    }
    if (plan.kind === 'DELETE' || (plan.kind === 'CLARIFY' && plan.deletion?.deleteRequested)) {
      session.action = null
      if (session.pending) {
        addMessage(session, 'assistant', '请先完成或取消当前记账，再开始删除。')
        return
      }
      await prepareDeletion(session, request.text, plan.deletion, action.revision)
      return
    }
    if (request.deleteContext) {
      session.action = null
      addMessage(session, 'assistant', ['RECORD', 'QUERY', 'RECORD_THEN_QUERY'].includes(plan.kind)
        ? '当前正在处理删除，若要改做记账、查账或修改，请先取消删除。'
        : plan.message || '请补充账单编号、金额或日期。')
      return
    }
    if(plan.draft) plan.draft=normalizeTime(plan.draft,request,request.pending?.draft)
    if(plan.pending?.draft) plan.pending.draft=plan.draft || normalizeTime(plan.pending.draft,request,request.pending?.draft)
    session.action = null
    session.pending = plan.pending || null
    if (plan.kind === 'RECORD' || plan.kind === 'RECORD_THEN_QUERY') {
      saveAction(session, plan.draft, plan.query)
    } else if (plan.kind === 'QUERY') {
      session.action = { stage: 'query', query: plan.query }
    } else {
      addMessage(session, 'assistant', plan.message || '请补充消费信息。', plan.kind === 'REFUSE' ? 'REFUSE' : null)
    }
  }
  if (session.action?.stage === 'save') {
    const { actionId, bill, query } = session.action
    persist()
    const receipt = session.mode === 'demo' ? props.saveDemo(actionId, bill) : await api.chatRecord({ actionId, bill })
    session.pending = null
    session.billReference = [String(receipt.billId)]
    session.deletionReference = session.billReference.slice()
    session.action = query ? { stage: 'query', query } : null
    addMessage(session, 'assistant', `${session.mode === 'demo' ? '演示账本' : '已入账'} · #${receipt.billId}\n${displayBillTime(bill)} · ${bill.category} · ¥${props.money(bill.amount)}`)
    persist()
    emit('recorded', session.mode, { type: 'added', month: bill.occurredAt?.slice(0, 7) })
  }
  if (session.action?.stage === 'query') {
    const result = await queryLedger(session, session.action.query)
    session.action = null
    addMessage(session, 'assistant', result)
  }
}

async function run(session, task) {
  if (jobs.has(session.id)) return
  jobs.add(session.id)
  session.error = ''
  try {
    await task()
  } catch (error) {
    session.error = error.message || '处理失败，请重试'
    if (session.action?.stage === 'parse') {
      const action = session.action
      session.action = null
      // 失败请求仅供用户选择重试，不再占用正在处理的位置。
      session.retryableParse = action
      if (action.request.deleteContext) {
        if (activeDeletion(session, action.revision)) {
          const state = waitingDeletion(session, deletions.get(session.id).filter)
          session.retryableParse = { ...action, revision: state.revision }
          addMessage(session, 'assistant', '这次未能解析删除条件，尚未执行删除。请直接补充账单编号、金额或日期，例如“编号161”或“昨天25元那笔”；也可以输入“取消删除”。')
        } else session.retryableParse = null
      } else {
        addMessage(session, 'assistant', '这次未能理解你的消息，尚未执行操作。你可以继续输入、取消本次解析，或选择重试。')
      }
    }
  } finally {
    jobs.delete(session.id)
    persist()
  }
}

function submit() {
  const session = current.value
  const text = session.input.trim()
  if (!text || session.action || jobs.has(session.id)) return
  session.input = ''
  const mentionedId = mentionedBillIds.get(session.id)
  mentionedBillIds.delete(session.id)
  if (session.retryableParse && cancellation(text)) {
    addMessage(session, 'user', text)
    cancelParsing()
    return
  }
  session.retryableParse = null
  session.error = ''
  const refused = screenBoundary(text)
  if (refused) {
    addMessage(session, 'user', text)
    addMessage(session, 'assistant', refused.reply, 'REFUSE')
    return
  }
  const askedBillId = awaitingBillIds.delete(session.id)
  const state = deletions.get(session.id)
  const referenceIds = state?.matches.length > 1
    ? state.matches.map(bill => String(bill.id))
    : state?.referenceIds || session.deletionReference || []
  if (state) {
    if (cancellation(text)) {
      addMessage(session, 'user', text)
      cancelDeletion(session)
      return
    }
    if (rejection(text)) {
      waitingDeletion(session, {})
      addMessage(session, 'user', text)
      addMessage(session, 'assistant', '请重新告诉我账单编号、金额或日期。')
      return
    }
    if (isBareDeleteRequest(text)) {
      addMessage(session, 'user', text)
      addMessage(session, 'assistant', state.phase === 'AWAITING_CONFIRM'
        ? '请核对上方账单，点击“确认删除”或回复“确认删除”后再删除。'
        : state.phase === 'SELECTING' ? '请先从候选账单中选择一笔，再确认删除。'
          : '请补充账单的金额、日期、类别、商户或编号。')
      return
    }
    if (confirmation(text)) {
      addMessage(session, 'user', text)
      if (state.phase === 'AWAITING_CONFIRM') confirmDeletion(session)
      else addMessage(session, 'assistant', '请先指定或选择一笔账单，再确认删除。')
      return
    }
    if (switchingTask(text)) {
      addMessage(session, 'user', text)
      addMessage(session, 'assistant', '当前正在处理删除，若要改做记账、查账或修改，请先取消删除。')
      return
    }
    const explicit = explicitBillId(text, state.phase === 'WAITING_TARGET' && state.askedId)
    if (explicit.id || explicit.error) {
      addMessage(session, 'user', text)
      run(session, () => prepareDeletion(session, text, {}, state.revision))
      return
    }
    // 有新条件时先使旧快照失效，模型返回后才可展示新的确认卡。
    waitingDeletion(session, state.filter)
  } else {
    if (confirmation(text) || rejection(text) || cancellation(text)) {
      addMessage(session, 'user', text)
      addMessage(session, 'assistant', '当前没有待确认的删除，请重新指定账单并查看确认卡。')
      return
    }
    if (isDeleteRequest(text) && switchingTask(text)) {
      addMessage(session, 'user', text)
      addMessage(session, 'assistant', '请单独说明要删除，还是记账、查询或修改。')
      return
    }
    const mention = explicitBillId(text, askedBillId)
    if ((mention.id || mention.error) && !isDeleteRequest(text) && !switchingTask(text)) {
      // 重新指定目标时先失效旧引用，编号错误时也不能误改之前的账单。
      session.billReference = []
      session.deletionReference = []
      if (mention.error) awaitingBillIds.add(session.id)
      addMessage(session, 'user', text)
      if (!mention.error) {
        const checked = mergeDeletionFilter(text, {}, null, askedBillId, session.mode === 'demo')
        if (checked.error) {
          addMessage(session, 'assistant', checked.error)
          return
        }
        mentionedBillIds.set(session.id, mention.id)
        // 用户刚明确指定的单笔目标同时供修改和删除使用，覆盖旧查询结果。
        session.billReference = [mention.id]
        session.deletionReference = session.billReference.slice()
      }
      addMessage(session, 'assistant', mention.error || `账单 #${mention.id}，你想查看、修改还是删除？`)
      return
    }
    if (!session.pending && /^\d+$/.test(text)) {
      addMessage(session, 'user', text)
      addMessage(session, 'assistant', `你说的“${text}”是消费金额还是账单编号？如果是账单，请说明想查看、修改还是删除。`)
      return
    }
    if (/改|更正|记错|不是/.test(text) && !session.pending) {
      addMessage(session, 'user', text)
      run(session, () => changeBill(session, text))
      return
    }
  }
  if (!state && isDeleteRequest(text)) {
    if (session.pending) {
      addMessage(session, 'user', text)
      addMessage(session, 'assistant', '请先完成或取消当前记账，再开始删除。')
      return
    }
    const targetId = isBareDeleteRequest(text) ? mentionedId : null
    const next = waitingDeletion(session, { deleteRequested: true, useReference: false,
      ...(targetId ? { billId: targetId } : {}) })
    if (isBareDeleteRequest(text)) {
      addMessage(session, 'user', text)
      if (targetId) run(session, () => prepareDeletion(session, text, {}, next.revision))
      else addMessage(session, 'assistant', '请补充账单的金额、日期、类别、商户或编号。')
      return
    }
    const mention = explicitBillId(text)
    if (mention.error) {
      addMessage(session, 'user', text)
      addMessage(session, 'assistant', mention.error)
      return
    }
  }
  const active = deletions.get(session.id)
  // 具体筛选条件仍走原有的多轮解析；序号只能按已展示的账单顺序解释。
  const hasOrdinal = /(?:倒数)?第[零〇一二两三四五六七八九十百\d]+笔|最后一笔|上一笔/.test(text)
  const bareReference = /^(?:(?:请|帮我|把|将|就|是|可以)\s*|(?:删除|删掉|删了|删)\s*)*(?:刚才|刚刚)?(?:的)?[这那]笔(?:账单)?(?:(?:删除|删掉|删了|删|吧|。|！|!|\s))*$/.test(text)
  const relative = active && !explicitBillId(text).id && (hasOrdinal || bareReference)
  const chatMessages = session.messages.filter(message => message.kind !== 'ADVICE')
  const userMessages = chatMessages.flatMap((message, index) => message.role === 'user' ? [index] : [])
  const start = userMessages.at(-6) ?? 0
  const history = chatMessages.slice(start).map(({ role, content }) => ({ role, content }))
  session.action = {
    stage: 'parse', month: props.month, revision: active?.revision,
    request: {
      text, history, pending: session.pending, sentAt: Date.now(),
      ...(relative ? { referenceIds } : {}),
      deleteContext: active ? { operation: 'DELETE', filter: active.filter } : null,
    },
  }
  addMessage(session, 'user', text)
  run(session, () => runAction(session))
}

function retry() {
  const session = current.value
  if (jobs.has(session.id)) return
  if (!session.action && session.retryableParse) {
    const action = session.retryableParse
    session.retryableParse = null
    if (action.request.deleteContext && !activeDeletion(session, action.revision)) return
    session.action = action
  }
  if (!session.action) return
  run(session, () => runAction(session))
}

function cancelParsing() {
  const session = current.value
  if (jobs.has(session.id) || session.action || !session.retryableParse) return
  if (session.retryableParse.request.deleteContext) cancelDeletion(session)
  else {
    session.retryableParse = null
    session.error = ''
    addMessage(session, 'assistant', '已取消本次解析。')
  }
  persist()
}

function cancelPending() {
  const session = current.value
  if (jobs.has(session.id) || session.action) return
  session.pending = null
  session.retryableParse = null
  session.error = ''
  persist()
}

function confirmReceipt() {
  const session = current.value
  if (session.action || jobs.has(session.id) || !complete(session.pending?.draft)) return
  saveAction(session, session.pending.draft, session.pending.query)
  run(session, () => runAction(session))
}

async function upload(event) {
  const file = event.target.files?.[0]
  event.target.value = ''
  const session = current.value
  if (!file || session.action || session.pending || deletions.has(session.id) || jobs.has(session.id)) return
  if (session.mode === 'demo') {
    session.error = '小票识别需要在账本设置中连接后端。'
    return
  }
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 10 * 1024 * 1024) {
    session.error = '请选择 10 MB 以内的 JPG、PNG 或 WebP 图片。'
    return
  }
  addMessage(session, 'user', '识别小票')
  await run(session, async () => {
    const draft = await api.ocr(file)
    if (draft.occurredAt?.length === 10) draft.occurredAt += ' 00:00:00'
    if (draft.occurredAt) draft.occurredAt = draft.occurredAt.replace('T', ' ')
    session.pending = { source: 'RECEIPT', draft, query: null }
    addMessage(session, 'assistant', complete(draft) ? '请核对小票，确认后入账。' : '请回复补充或更正小票信息。')
  })
}
</script>

<template>
  <section v-if="current" class="card ledger-chat">
    <button class="secondary chat-history-toggle" type="button" :aria-expanded="historyOpen"
      @click="historyOpen = !historyOpen">会话历史</button>
    <aside class="chat-history" :class="{ 'chat-history-open': historyOpen }" aria-label="会话历史">
      <button class="secondary" type="button" @click="newChat"><Plus :size="16"/>新建会话</button>
      <div class="chat-history-list">
        <div v-for="session in visibleHistory" :key="session.id" class="chat-history-item">
          <button class="chat-select" :aria-current="session.id === current.id ? 'true' : undefined"
            @click="select(session.id)">{{ session.messages[0]?.content || '新会话' }}</button>
          <button class="icon" type="button" aria-label="删除会话" :disabled="jobs.has(session.id)"
            @click="askToDeleteChat(session)"><Trash2 :size="15"/></button>
        </div>
      </div>
    </aside>
    <div class="chat-main">
      <div ref="transcript" class="transcript" role="log" aria-label="对话">
        <p v-if="!current.messages.length" class="empty">
          {{ mode === 'demo' ? '本地演示 · ' : '' }}试试「昨天午饭花了 25 元」或「这个月花了多少」。
        </p>
        <div v-for="(message, index) in current.messages" :key="index" class="chat-message"
          :class="['chat-' + message.role, { 'chat-boundary': message.kind === 'REFUSE' }]"><span
            v-if="message.kind === 'REFUSE'" class="boundary-tag">边界提示 · 未执行</span>{{ message.content.replace(/(\d{4}-\d{2}-\d{2}) 00:00:00/g,'$1（时间未指定）') }}</div>
        <div v-if="current.pending?.draft" class="chat-draft">
          <strong>{{ current.pending.source === 'RECEIPT' ? '小票账单' : '待补充账单' }}</strong>
          <p>{{ current.pending.draft.amount == null ? '金额待补' : '¥' + money(current.pending.draft.amount) }}
            · {{ current.pending.draft.category || '分类待补' }} · {{ current.pending.draft.occurredAt || '日期待补' }}</p>
          <p v-if="current.pending.draft.merchant || current.pending.draft.note">
            {{ [current.pending.draft.merchant, current.pending.draft.note].filter(Boolean).join(' · ') }}
          </p>
          <button v-if="current.pending.source === 'RECEIPT' && complete(current.pending.draft)" class="primary"
            type="button" :disabled="jobs.has(current.id) || !!current.action || !!deletion" @click="confirmReceipt">确认入账</button>
        </div>
      </div>
      <div v-if="deletion?.phase === 'WAITING_TARGET'" class="chat-actions" role="status">
        <span>请在下面继续补充账单编号、金额或日期。</span>
        <button class="secondary" type="button" @click="cancelDeletion(current)">取消删除</button>
      </div>
      <section v-if="deletion && deletion.matches.length" class="chat-draft delete-preview"
        :aria-labelledby="'delete-preview-title-' + current.id">
        <h3 class="delete-preview-title" :id="'delete-preview-title-' + current.id">
          {{ deletion.matches.length === 1 ? '确认要删除的账单' : '找到 ' + deletion.matches.length + ' 笔账单，请选择一笔' }}
        </h3>
        <fieldset class="delete-preview-fields" :disabled="jobs.has(current.id)"
          :aria-labelledby="'delete-preview-title-' + current.id">
          <div class="delete-candidates">
            <div v-for="bill in deletion.matches" :key="bill.id">
              <label>
                <input v-if="deletion.matches.length > 1" v-model="deletion.selectedId" type="radio" @change="selectDeletion(bill.id)"
                  :name="'delete-bill-' + current.id" :value="String(bill.id)">
                #{{ bill.id }} · {{ displayBillTime(bill) }} · {{ bill.category }} · ¥{{ money(bill.amount) }}
                <span v-if="bill.merchant"> · {{ bill.merchant }}</span>
                <span v-if="bill.note"> · {{ bill.note }}</span>
              </label>
            </div>
          </div>
          <div class="delete-actions">
            <button class="secondary" type="button" @click="cancelDeletion(current)">取消</button>
            <button class="primary" type="button" :disabled="deletion.selectedId == null" @click="confirmDeletion(current)">确认删除</button>
          </div>
        </fieldset>
      </section>
      <p v-if="current.error || storageError" class="budget-error" role="alert">{{ current.error || storageError }}</p>
      <p v-if="jobs.has(current.id)" role="status">正在处理…</p>
      <div v-else-if="current.action || current.retryableParse" class="chat-actions">
        <button class="secondary" type="button" @click="retry">
          {{ current.action ? { parse: '重试解析', save: '重试入账', query: '重试查询' }[current.action.stage] : '重试解析' }}
        </button>
        <button v-if="current.retryableParse" class="secondary" type="button" @click="cancelParsing">取消本次解析</button>
      </div>
      <form @submit.prevent="submit">
        <div class="ai-input">
          <input ref="input" v-model="current.input" maxlength="4000"
            :placeholder="deletion?.phase === 'WAITING_TARGET' ? '继续补充账单编号、金额或日期…' : '说说你想记的消费，或问问账本'"
            aria-label="AI 输入" :disabled="jobs.has(current.id) || !!current.action">
          <button class="send" :disabled="!current.input.trim() || jobs.has(current.id) || !!current.action"
            aria-label="发送"><Send :size="19"/></button>
        </div>
        <div class="chat-actions">
          <label class="upload"><Upload :size="15"/>识别小票
            <input type="file" accept="image/jpeg,image/png,image/webp"
              :disabled="jobs.has(current.id) || !!current.action || !!current.pending || !!deletion" @change="upload">
          </label>
          <button v-if="current.pending && !current.action" class="text-button" type="button"
            :disabled="jobs.has(current.id)" @click="cancelPending">取消待办</button>
        </div>
      </form>
    </div>
    <dialog ref="chatDeleteDialog" class="dialog chat-delete-dialog" role="alertdialog"
      aria-labelledby="chat-delete-title" aria-describedby="chat-delete-description" @close="chatToDelete = null">
      <h2 id="chat-delete-title">删除这段对话？</h2>
      <p id="chat-delete-description">这段聊天记录删除后无法恢复，已入账的账单会保留。</p>
      <div class="dialog-actions">
        <button class="secondary" type="button" autofocus @click="chatDeleteDialog.close()">取消</button>
        <button class="danger" type="button" @click="confirmChatDelete">确认删除对话</button>
      </div>
    </dialog>
  </section>
</template>
