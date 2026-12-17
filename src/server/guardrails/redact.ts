import { containsOrderToken, maskOrderTokens } from '../orders/order-id.js';

/**
 * 个人信息脱敏：手机号、身份证号、邮箱。
 *
 * 顺序刻意固定为先身份证、再手机号、最后邮箱：
 * - 身份证 18 位中可能含有 11 位数字段，先遮盖可避免手机号规则切入；
 * - 手机号要求 11 位且以 1 开头，订单号（SC-…）与政策时限（7 天）不会命中；
 * - 邮箱用原子匹配整体替换，保留首字符便于顾客核对。
 *
 * 遮盖约定：手机号 138****5678，身份证 110101********1234，邮箱 a***@example.com。
 */

/** 身份证：18 位，前 6 + 中间 8 + 后 4；末位允许 X/x。 */
const ID_CARD_PATTERN = /(?<![0-9])([0-9]{6})[0-9]{8}([0-9]{3}[0-9Xx])(?![0-9Xx])/gu;
/**
 * 手机号：11 位，1 开头且第二位 3-9，保留前 3 后 4。
 * 前面不能紧跟字母或数字（避免长编号里的数字段），但允许连字符：
 * 「联系电话-13812345678」照常遮盖；SC- 订单号在 redactPii 里先行保护。
 */
const PHONE_PATTERN = /(?<![0-9A-Za-z])(1[3-9][0-9])[0-9]{4}([0-9]{4})(?![0-9])/gu;

/** 订单号里的纯数字段（SC-13812345678）：脱敏前占位保护，脱敏后原样还原。 */
const ORDER_ID_PHONE_PATTERN = /(SC-)(1[3-9][0-9][0-9]{7})/gu;
/** 邮箱：本地部分 + @ + 域名，保留首字符与完整域名。 */
const EMAIL_PATTERN = /([A-Za-z0-9._%+-])([A-Za-z0-9._%+-]*)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/gu;

/** 脱敏入口：遮盖文本中的手机号、身份证号和邮箱，未识别的业务数字（订单号、政策时限）原样保留。 */
export function redactPii(text: string): string {
  // 订单号占位：先用不含数字的标记替换 SC- 订单号，避免其中的手机号形态数字被误遮盖，原值暂存待还原。
  const orderIds: string[] = [];
  const protectedText = text.replace(ORDER_ID_PHONE_PATTERN, (match: string) => {
    orderIds.push(match);
    return `__SC_ORDER_${orderIds.length - 1}__`;
  });

  // 逐类遮盖：按身份证、手机号、邮箱顺序替换，前者先处理可防止 18 位身份证里的数字段被手机号规则切入。
  // 保留前 6/前 3/首字符便于顾客核对，中间用星号替代；邮箱域名整体保留。
  const redacted = protectedText
    .replace(ID_CARD_PATTERN, (_match, first6: string, last4: string) => `${first6}********${last4}`)
    .replace(PHONE_PATTERN, (_match, first3: string, last4: string) => `${first3}****${last4}`)
    .replace(EMAIL_PATTERN, (_match, first: string, _rest: string, domain: string) => `${first}***@${domain}`);

  // 占位还原：按索引把标记换回原订单号，保证纯数字订单号这类业务数字不被脱敏影响。
  return orderIds.reduce(
    (result, orderId, index) => result.replace(`__SC_ORDER_${index}__`, orderId),
    redacted
  );
}

/**
 * 地址信息脱敏：遮盖「省/市/区 + 路/街/号/栋/室」构成的中文地址串。
 *
 * 通用脱敏只处理手机号、身份证与邮箱；地址属于顾客业务数据，不能进入模型请求。
 * 这里只在地址句式中匹配，避免把「换货期限」等政策措辞误判成地址。
 */
const ADDRESS_SEGMENT_PATTERN =
  /[\u4e00-\u9fa5]{2,10}(?:省|市|自治区)[\u4e00-\u9fa5]{0,10}(?:区|县)[,，\s]*[\u4e00-\u9fa5\d]{0,20}(?:路|街|道|号|栋|室|楼|弄)/gu;

/**
 * 在通用脱敏之外再遮盖地址原文。
 *
 * 用于构造发往第三方模型的问题文本，以及地址摘要中除手机号以外的字段：
 * 地址不进入模型，展示给顾客时也不夹带可用于识别的联系方式。
 */
const ADDRESS_RECIPIENT_PATTERN =
  /[\u4e00-\u9fa5]{2,4}[,，](?:1[3-9]\d[\d*]{7}\d)(?=[,，])/gu;

export function redactAddressInfo(text: string): string {
  return text
    .replace(ADDRESS_SEGMENT_PATTERN, '[地址已遮盖]')
    // 收货人姓名紧邻掩码手机号时一并遮盖，避免姓名随地址段泄露给模型。
    .replace(ADDRESS_RECIPIENT_PATTERN, '[收货人已遮盖]')
    // 兜底：地址字段中夹带的其它手机号/邮箱即使脱离地址句式也要遮盖。
    .replace(PHONE_PATTERN, (_match, first3: string, last4: string) => `${first3}****${last4}`)
    .replace(EMAIL_PATTERN, (_match, first: string, _rest: string, domain: string) => `${first}***@${domain}`);
}

/** 省略行政区划的路名门牌（如「朝阳区建国路88号」）。 */
const STREET_PATTERN =
  /(?:[\u4e00-\u9fa5]{2,8}(?:省|市|自治区|区|县))?[\u4e00-\u9fa5]{2,12}(?:路|街|道|巷|弄)\s*[0-9]+\s*号?/gu;

/**
 * 供应商请求、政策正文和缓存共用此隐私边界。
 * 查单等站内业务应读取本地请求值，归属校验需要保留原单号。
 */
export function redactPolicyText(text: string): string {
  const withoutOrders = maskOrderTokens(text);
  return redactPii(redactAddressInfo(withoutOrders)).replace(STREET_PATTERN, '[地址]');
}

/**
 * 写入前判断纯文本是否含有可识别的受限个人信息：手机号、身份证号、邮箱、
 * 中文地址或订单号。复用既有脱敏规则的命中结果，只返回布尔值，不回显命中原文。
 * 规则无法识别的信息仍需页面提示顾客自行避免填写。
 */
export function containsSensitiveInfo(text: string): boolean {
  return containsOrderToken(text) || redactPolicyText(text) !== text;
}
