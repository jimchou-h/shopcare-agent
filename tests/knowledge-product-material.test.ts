import { describe, expect, it } from 'vitest';
import { normalizeText, type SourceRecord } from '../scripts/knowledge/contract.js';
import { buildProductBlocks, validateProductReference } from '../scripts/knowledge/product-material.js';

const table: SourceRecord = {
  docId: 'demo-earbuds-specs',
  revision: 'v1',
  kind: 'table',
  scope: 'demo',
  applicability: { type: 'timeless' },
  path: 'earbuds-specs.csv',
  clauseIds: [],
  catalogVersion: '2026-12-15.1'
};

const specsCsv = [
  'sku_id,model,spec_key,label,value,unit,notes',
  'l1,L1,battery-life,单次续航,6,小时,"🎧 单次,""满电""',
  '使用耳机"',
  'l1,L1,case-battery-life,充电盒总续航,24,小时,含充电盒',
  'l1-pro,L1 Pro,battery-life,单次续航,8,小时,耳机单次',
  'l1-pro,L1 Pro,case-battery-life,充电盒总续航,32,小时,含充电盒'
];

describe('离线商品资料', () => {
  it('表头及带引号跨行的记录可按码点区间和源行回读', () => {
    const source = normalizeText(Buffer.from(`\uFEFF${specsCsv.join('\r\n')}\r\n`));
    const blocks = buildProductBlocks(table, source);
    const [header, row, next] = blocks;
    expect(blocks).toHaveLength(5);
    expect(header).toMatchObject({ type: 'table_header', firstLine: 1, lastLine: 1 });
    expect(row).toMatchObject({
      type: 'table_row',
      firstLine: 2,
      lastLine: 3,
      parentId: 'b1',
      columns: ['sku_id', 'model', 'spec_key', 'label', 'value', 'unit', 'notes'],
      values: ['l1', 'L1', 'battery-life', '单次续航', '6', '小时', '🎧 单次,"满电"\n使用耳机']
    });
    expect([...source].slice(header!.start, header!.end).join('')).toBe(specsCsv[0]);
    expect([...source].slice(row!.start, row!.end).join('')).toBe(`${specsCsv[1]}\n${specsCsv[2]}`);
    expect(next).toMatchObject({ firstLine: 4, lastLine: 4 });
    expect([...source].slice(next!.start, next!.end).join('')).toBe(specsCsv[3]);
  });

  it.each([
    ['unknown_sku', 'l9,L1,battery-life,单次续航,6,小时,'],
    ['product_model_mismatch', 'l1-pro,L1,battery-life,单次续航,6,小时,'],
    ['product_fact_mismatch', 'l1,L1,battery-life,单次续航,32,小时,'],
    ['product_fact_mismatch', 'l1,L1,battery-life,单次续航,6,分钟,'],
    ['product_fact_mismatch', 'l1,L1,battery-life,充电盒总续航,6,小时,'],
    ['invalid_table_row', 'l1,L1,battery-life,单次续航,6,小时,未转义,逗号'],
    ['invalid_csv', 'l1,L1,battery-life,单次续航,6,小时,未转义"引号']
  ])('按源行拒绝不合法或与目录冲突的记录（%s）', (reason, row) => {
    const source = [specsCsv[0], row, ...specsCsv.slice(3)].join('\n');
    expect(() => buildProductBlocks(table, source)).toThrow(
      expect.objectContaining({ reason, line: 2 })
    );
  });

  it('前一记录占两行时，未知 SKU 的错误定位仍使用物理行号', () => {
    const source = [...specsCsv.slice(0, 3), 'l9,L1,case-battery-life,充电盒总续航,24,小时,'].join('\n');
    expect(() => buildProductBlocks(table, source)).toThrow(
      expect.objectContaining({ reason: 'unknown_sku', line: 4, message: 'unknown_sku' })
    );
  });

  it('两款型号的原装配件按 SKU、名称、数量与单位核对', () => {
    const accessories = [
      'sku_id,model,accessory_key,name,quantity,unit,notes',
      'l1,L1,usb-c-cable,USB-C 充电线,1,根,',
      'l1-pro,L1 Pro,magnetic-cable,磁吸充电线,1,根,'
    ].join('\n');
    const record = { ...table, docId: 'demo-earbuds-accessories', path: 'earbuds-accessories.csv' };
    expect(buildProductBlocks(record, accessories)).toHaveLength(3);
    expect(() => buildProductBlocks(record, accessories.replace('磁吸充电线,1,根', '磁吸充电线,2,根')))
      .toThrow(expect.objectContaining({ reason: 'product_fact_mismatch', line: 3 }));
    expect(() => buildProductBlocks(record, accessories.replace('磁吸充电线,1,根', 'USB-C 充电线,1,根')))
      .toThrow(expect.objectContaining({ reason: 'product_fact_mismatch', line: 3 }));
  });

  it('拒绝标题错位、重复资料行和不完整的续航对照', () => {
    expect(() => buildProductBlocks(table, specsCsv.join('\n').replace('value,unit', 'value,value')))
      .toThrow(expect.objectContaining({ reason: 'invalid_table_header', line: 1 }));
    expect(() => buildProductBlocks(table, [...specsCsv, specsCsv[5]].join('\n')))
      .toThrow(expect.objectContaining({ reason: 'duplicate_product_fact', line: 7 }));
    expect(() => buildProductBlocks(table, specsCsv.slice(0, 5).join('\n')))
      .toThrow(expect.objectContaining({ reason: 'incomplete_product_table', line: 1 }));
  });

  it('商品快照绑定明确的权威目录版本', () => {
    const source = specsCsv.join('\n');
    const { catalogVersion: _version, ...missingVersion } = table;
    expect(() => buildProductBlocks(missingVersion, source))
      .toThrow(expect.objectContaining({ reason: 'missing_product_catalog_version', line: 1 }));
    expect(() => buildProductBlocks({ ...table, catalogVersion: '2026-12-16.1' }, source))
      .toThrow(expect.objectContaining({ reason: 'product_catalog_version_mismatch', line: 1 }));
  });

  it('说明书登记必须绑定实际存在的商品', () => {
    const manual: SourceRecord = { ...table, kind: 'manual', path: 'manual.md' };
    expect(() => validateProductReference({ ...manual, skuId: 'l1' })).not.toThrow();
    expect(() => validateProductReference({ ...manual, skuId: 'l9' }))
      .toThrow(expect.objectContaining({ reason: 'unknown_sku', line: 1 }));
    expect(() => validateProductReference(manual))
      .toThrow(expect.objectContaining({ reason: 'missing_product_sku', line: 1 }));
  });
});
