/** 改地址流程的稳定文案；顾客可见内容与服务端错误提示都在这里集中维护。 */
export const ADDRESS_FLOW_MESSAGES = {
  addressStep: '请输入新的收货地址，格式为「收货人,手机号,省市区,详细地址」。',
  addressUnknown: '地址信息还不完整，请按示例补齐后再提交。',
  summaryHint: '请核对上方地址摘要并点击确认提交。',
  cancelled: '已取消本次改地址，订单地址未变。',
  noActiveFlow: '当前没有正在办理的改地址，请重新发起。',
  sessionRequired: '请先领取示例订单，再办理改地址。',
  orderQueryConflict: '请先完成或取消改地址，再查询订单。',
  notFound: '订单不存在或已被清理，无法修改地址。',
  alreadyChanged: '这笔订单的地址已修改，无需重复办理。',
  ineligible: '订单已发货，无法修改地址。',
  superseded: '这次确认已被新的操作取代，请重新发起改地址。',
  expired: '确认已过期，请重新发起改地址。',
  invalidConfirmation: '确认标识无效，请重新发起改地址。'
} as const;
