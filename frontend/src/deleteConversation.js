export const normalizeReply = text => text.trim().replace(/[。！!？?，,；;、.]+$/u, '').trim()
export const confirmation = text => ['是', '是的', '确认', '确认删除', '确定删除', '删吧'].includes(normalizeReply(text))
export const cancellation = text => ['取消', '不删了', '先不删', '不要删除', '取消删除'].includes(normalizeReply(text))
export const rejection = text => normalizeReply(text) === '不是'
export function switchingTask(text) {
  const explicitTask = /(?:^查|(?:帮我|请|想|再|并|然后)查|记一笔|记账|记录|再记|并记|查(?:询|看|账)|花了多少|多少笔|改成|改为|更正)/.test(text)
  const newSpending = /花了|买了|付了/.test(text) && !/删除|删掉|账单|那笔|这笔/.test(text)
  return explicitTask || newSpending
}

export function explicitBillId(text, allowBare = false) {
  const correction = text.match(/(?:不是|是)\s*(?:#|编号)?\s*([A-Za-z0-9-]+)\s*[，,]?\s*(?:而?是|不是)\s*(?:#|编号)?\s*([A-Za-z0-9-]+)/)
  if (correction && !/元|块/.test(text)) {
    return { id: text.trim().startsWith('不是') ? correction[2] : correction[1] }
  }
  const selection = text.match(/(?:选|选择)\s*([A-Za-z0-9-]+)(?=\s*(?:并删除|号|账单|$))/)?.[1]
  const ids = [...text.matchAll(/#([A-Za-z0-9-]+)|(?:编号|账单)\s*([A-Za-z0-9-]+)|([A-Za-z0-9-]+)\s*(?:号账单|这个账单)/g)]
    .map(match => match[1] || match[2] || match[3])
  if (selection) ids.push(selection)
  if (!ids.length && allowBare && /^\d+$/.test(text.trim())) ids.push(text.trim())
  if (new Set(ids).size > 1) return { error: '请一次指定一个账单编号。' }
  return { id: ids[0] }
}

export function mergeDeletionFilter(text, incoming = {}, previous, allowBare = false, demo = false) {
  const explicit = explicitBillId(text, allowBare)
  if (explicit.error) return explicit
  const fields = ['billId', 'amount', 'start', 'end', 'time', 'category', 'merchant']
  const filter = { ...previous, deleteRequested: true, useReference: previous?.useReference || false }
  for (const field of fields) {
    const value = incoming[field]
    if (value != null && value !== '') filter[field] = value
  }
  if (explicit.id) {
    if (incoming.billId != null && incoming.billId !== explicit.id) return { error: '编号条件冲突，请重新说明要删除哪笔账单。' }
    filter.billId = explicit.id
    filter.useReference = false
  } else if (incoming.billId != null && incoming.billId !== previous?.billId) {
    return { error: '请明确提供账单编号，不能从模型回复中推定编号。' }
  }
  if (filter.billId != null && (typeof filter.billId !== 'string' || (!demo
      && (!/^[1-9]\d*$/.test(filter.billId) || BigInt(filter.billId) > 9223372036854775807n)))) {
    return { error: '账单编号无效，请提供有效编号。' }
  }
  if (incoming.useReference) filter.useReference = true
  return { filter }
}
