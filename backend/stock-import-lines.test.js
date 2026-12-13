'use strict';
const ExcelJS = require('exceljs');
const { parseFile, matchRows, MAX_BYTES } = require('./services/stock/import-lines');
const goods = [{ id: 10, title: 'Test Product', article: 'A01', barcode: '00123', unit: 'шт', service_unit: 'мл', unit_equals: 5, stock_active: true }];
const csv = text => parseFile(Buffer.from(text));
test('UTF8 BOM, semicolon, comma decimals, service units and optional discount', async () => {
  const rows = await csv('\uFEFFАРТИКУЛ;Цена;Количество;Единица;Скидка\nA01;12,5;2;мл;10');
  expect(matchRows(rows, goods)).toEqual({ lines: [{ goodRowId:10,title:'Test Product',unit:'шт',service_unit:'мл',costPerUnit:12.5,qty:2,unitType:2,discount:10 }], unmatched:[] });
});
test('comma CSV preserves quoted names and uses normalized title fallback', async () => {
  const rows = await csv('Товар,Цена,Количество\n" test   PRODUCT ",3,2');
  expect(matchRows(rows,goods).lines).toHaveLength(1);
});
test('xlsx generated in memory and barcode matching preserve leading zeros',async()=>{
  const book = new ExcelJS.Workbook(); const sheet = book.addWorksheet('Import');
  sheet.addRows([['Штрихкод','Цена','Количество'],['00123',4,3]]);
  const rows = await parseFile(Buffer.from(await book.xlsx.writeBuffer()));
  expect(matchRows(rows,goods).lines[0]).toMatchObject({goodRowId:10,costPerUnit:4,qty:3,unitType:1});
});
test('article precedes barcode and ambiguous match is reported',()=>{
  const rows=[['Артикул','Штрихкод','Цена','Количество'],['A01','other',2,1]];
  expect(matchRows(rows,goods).lines[0].goodRowId).toBe(10);
  expect(matchRows(rows,[...goods,{...goods[0],id:11}]).unmatched[0].reason).toMatch(/несколько/);
});
test('unknown and invalid rows include sheet row numbers',()=>{
  const result=matchRows([['Артикул','Цена','Количество'],['none',1,1],['A01',2,-1],['A01',3,2]],goods);
  expect(result.lines).toHaveLength(1); expect(result.unmatched.map(r=>r.row)).toEqual([2,3]);
});
test.each([Buffer.from('%PDF-1.0'),Buffer.from([0,1,2]),Buffer.alloc(MAX_BYTES+1),Buffer.from('PK\u0003\u0004bad')])('reject bad signature/size',async data=>{
  await expect(parseFile(data)).rejects.toMatchObject({status:400});
});
test('missing headers and excessive rows fail explicitly',async()=>{
  expect(()=>matchRows([['Артикул'],['A01']],goods)).toThrow(/заголовки/);
  await expect(csv('Артикул;Цена;Количество\n'+'A01;1;1\n'.repeat(1001))).rejects.toMatchObject({status:400});
});
