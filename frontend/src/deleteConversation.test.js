import test from 'node:test'
import assert from 'node:assert/strict'
import { confirmation, cancellation, mergeDeletionFilter, switchingTask } from './deleteConversation.js'
import { matchBillsForDeletion } from './billDeletion.js'

test('confirmation is whole sentence and cancellation is distinct', () => {
  for (const text of ['是', '是的！', '确认删除。', '删吧']) assert.equal(confirmation(text), true)
  for (const text of ['是不是这笔', '确认一下金额', '是196不是195', '不要删除', '不是']) assert.equal(confirmation(text), false)
  for (const text of ['取消', '先不删', '不删了。']) assert.equal(cancellation(text), true)
})
test('correction replaces id and preserves amount; yuan is never an id', () => {
  const previous = { deleteRequested: true, billId: '195', amount: 25 }
  assert.deepEqual(mergeDeletionFilter('不是195，是196', {}, previous, true).filter,
    { ...previous, billId: '196', useReference: false })
  assert.equal(mergeDeletionFilter('195元那笔', { amount: 195 }, null, true).filter.billId, undefined)
  assert.ok(mergeDeletionFilter('编号195', { billId: '196' }, null, true).error)
})
test('all filters intersect, reference must exist, explicit id expressions match', () => {
  const rows = [{id: '195',amount:25,category:'餐饮',occurredAt:'2026-11-29 00:00:00'}]
  for (const text of ['#195删除','编号195删除','删除195号账单','195这个账单']) {
    const { filter } = mergeDeletionFilter(text, {deleteRequested:true}, null, true)
    assert.equal(matchBillsForDeletion(rows, [], text, filter, ['餐饮']).matches.length, 1)
  }
  assert.ok(matchBillsForDeletion(rows, [], '删除', {deleteRequested:true,billId:'195',amount:26}, ['餐饮']).message)
  assert.ok(matchBillsForDeletion(rows, [], '删除刚才那笔', {deleteRequested:true,useReference:true}, ['餐饮']).message)
})

test('selection is distinct from confirmation and invalid ids cannot become candidates', () => {
  assert.equal(mergeDeletionFilter('选195并删除', {}, null, false).filter.billId, '195')
  assert.equal(confirmation('选195并删除'), false)
  assert.ok(mergeDeletionFilter('编号9223372036854775808', {}, null).error)
  assert.ok(mergeDeletionFilter('编号0', {}, null).error)
  const rows = [{id:'195',amount:195,category:'餐饮',occurredAt:'2026-11-29 00:00:00',timePrecision:'DATE'}]
  assert.ok(matchBillsForDeletion(rows, [], '删除195元那笔', {deleteRequested:true}, ['餐饮']).matches)
  assert.ok(matchBillsForDeletion(rows, [], '删除编号195，00:00', {deleteRequested:true}, ['餐饮']).message)
})

test('a pending deletion blocks explicit new record, query and amount-change tasks', () => {
  for (const text of ['查昨天账单', '帮我查昨天消费', '今天午饭花了25元', '改成30元']) {
    assert.equal(switchingTask(text), true)
  }
  assert.equal(switchingTask('不是195，是196'), false)
  assert.equal(switchingTask('删除昨天花了25元那笔'), false)
})
