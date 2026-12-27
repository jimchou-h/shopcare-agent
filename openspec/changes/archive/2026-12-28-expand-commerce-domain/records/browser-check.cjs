const { spawn, spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const { chromium } = require('../../../../../node_modules/.pnpm/playwright@1.66.0/node_modules/playwright');
const root = path.resolve(__dirname, '../../../../..');
const app = process.argv[2] === 'parent' ? path.join(root, 'reports/commerce-browser-parent-6af737c-verified') : path.join(root, 'reports/commerce-browser-candidate-snapshot');
const version = process.argv[2] === 'parent' ? 'parent' : 'candidate';
const port = version === 'parent' ? 43003 : 43203;
const env = { ...process.env, CHAT_MODE:'preset', POLICY_ANSWER_CHAIN:'legacy', RETRIEVAL_STRATEGY:'rule', POLICY_VECTOR_BACKEND:'memory', TRACE_MODE:'off', REDIS_URL:'', DEEPSEEK_API_KEY:'', SILICONFLOW_API_KEY:'', LANGFUSE_PUBLIC_KEY:'', LANGFUSE_SECRET_KEY:'', LANGFUSE_BASE_URL:'', PORT:String(port-2), MCP_PORT:String(port-1), VITE_PORT:String(port), DATABASE_PATH:path.join(process.env.TEMP, `shopcare-pw-${version}-${Date.now()}.sqlite`), NODE_OPTIONS:`--require=${root.replaceAll('\\','/')}/tests/support/deny-external-network.cjs` };
env.MCP_INTERNAL_TOKEN = 'browser-test-internal-token';
env.MCP_DELEGATION_SECRET = 'browser-test-delegation-secret';
const children = version === 'parent'
  ? [spawn(process.execPath, ['scripts/dev.mjs'], { cwd:app, env, windowsHide:true })]
  : [spawn(process.execPath, [require.resolve('tsx/cli'), 'src/server/orders-mcp/index.ts', '--managed-dev'], { cwd:app, env, windowsHide:true }),
    spawn(process.execPath, [require.resolve('tsx/cli'), path.join(__dirname, 'browser-stub.ts')], { cwd:app, env, windowsHide:true }),
    spawn(process.execPath, [path.join(path.dirname(require.resolve('vite/package.json')), 'bin/vite.js'), '--host','127.0.0.1','--strictPort'], { cwd:app, env:{...env, API_PORT:String(port-2)}, windowsHide:true })];
for (const child of children) { child.stdout.on('data', d => process.stdout.write(d)); child.stderr.on('data', d => process.stderr.write(d)); }
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function main() {
  for (let i=0;i<60;i++) { try { const [web,api]=await Promise.all([fetch(`http://127.0.0.1:${port}/`),fetch(`http://127.0.0.1:${port-2}/api/chat/context`)]); if(web.ok && api.status>0) break; } catch {} await delay(500); if(i===59) throw Error('server not ready'); }
  const browser=await chromium.launch({headless:true, executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe'});
  try {
    for(const [width,height] of [[1280,800],[390,844]]) {
      const context=await browser.newContext({viewport:{width,height}});
      const page=await context.newPage();
      await page.goto(`http://127.0.0.1:${port}/`);
      console.log(`\n${version} ${width}x${height}\n${await page.locator('body').innerText()}`);
      console.log('buttons:', JSON.stringify(await page.locator('button').evaluateAll(xs=>xs.map(x=>({text:x.innerText, title:x.title, aria:x.getAttribute('aria-label'), visible:!!(x.offsetWidth||x.offsetHeight||x.getClientRects().length)})))));
      if(width===390) await page.getByRole('button',{name:'打开服务台导航'}).click();
      const claim=page.getByRole('button',{name:'领取示例订单',exact:true});
      if(await claim.isVisible()) {
        await claim.click();
        await page.waitForTimeout(1500);
        console.log('after claim:', await page.locator('body').innerText());
      }
      const query=page.getByRole('button',{name:'查询示例订单'});
      if(await query.isVisible()) {
        await query.click();
        const input=page.getByPlaceholder('输入你想咨询的售后问题…');
        console.log('query draft:',await input.inputValue());
        if(await input.inputValue()) await input.press('Enter');
        await page.waitForTimeout(2500);
        console.log('after query:', await page.locator('body').innerText());
      }
      if(version==='candidate') {
        const input=page.getByPlaceholder('输入你想咨询的售后问题…');
        // 先验证通用政策不要求型号，再走商品咨询与购买选择。
        await input.fill('我收到货以后几天内还能申请换货？');
        await input.press('Enter');
        await page.getByText(/自签收商品之日起\s*7\s*天内/).first().waitFor({ timeout:10000 });
        if (await page.getByText(/请提供具体型号/).count()) throw Error('换货期限误入商品咨询');
        await input.fill('L1 蓝牙耳机的规格是什么？');
        await input.press('Enter');
        await page.waitForTimeout(3500);
        console.log('after product question:',await page.locator('body').innerText());
        const action=page.getByRole('button',{name:'查看我买过的这款'}).last();
        if(await action.isVisible()) {
          await action.click();
          await page.waitForTimeout(1500);
          console.log('after purchases:',await page.locator('body').innerText());
          console.log('purchase buttons:',JSON.stringify(await page.locator('button').allTextContents()));
          // 查单卡也使用 purchase-list，只在购买记录中选择目标行。
          const rows=page.locator('.purchase-list > li:has(.purchase-details__meta)');
          console.log('purchase rows:', await rows.count());
          if(await rows.count()!==2) throw Error('购买记录应包含近期与历史两行');
          await page.screenshot({path:path.join(root,'reports',`commerce-candidate-${width}-purchases.png`),fullPage:true});
          if(await rows.count()===2) {
            const recentOrder=(await rows.first().innerText()).match(/SC-[A-Z0-9]{12}/)[0];
            await rows.last().getByRole('button',{name:'办理退货'}).click();
            await page.waitForTimeout(1200);
            console.log('after historical return:',await page.locator('body').innerText());
            await page.screenshot({path:path.join(root,'reports',`commerce-candidate-${width}-historical.png`),fullPage:true});
            await rows.first().getByRole('button',{name:'办理退货'}).click();
            await page.waitForTimeout(1200);
            console.log('after recent return:',await page.locator('body').innerText());
            const switchInput=page.getByPlaceholder('输入你想咨询的售后问题…');
            await switchInput.fill('L1 Pro 蓝牙耳机的规格是什么？');
            await switchInput.press('Enter');
            await page.waitForTimeout(1800);
            console.log('after switching SKU:',await page.locator('body').innerText());
            const oldButton=rows.last().getByRole('button',{name:'办理退货'});
            const disabled=await oldButton.isDisabled();
            console.log('old purchase action disabled:',disabled);
            if(!disabled) { await oldButton.click(); await page.waitForTimeout(1000); console.log('old purchase action result:',await page.locator('body').innerText()); }
            await page.getByRole('button',{name:'继续退货',exact:true}).last().click();
            await page.waitForTimeout(1200);
            console.log('after resume original:',await page.locator('body').innerText());
            await page.screenshot({path:path.join(root,'reports',`commerce-candidate-${width}-switch-resume.png`),fullPage:true});
            await page.getByRole('button',{name:'无理由退货',exact:true}).last().click();
            await page.waitForTimeout(1200);
            console.log('after reason:',await page.locator('body').innerText());
            await page.getByRole('button',{name:'商品完好，配件、赠品（如有）和原包装齐全'}).last().click();
            const summary=page.getByTestId('return-summary').last();
            await summary.waitFor({state:'visible'});
            console.log('summary:',await summary.innerText());
            await page.screenshot({path:path.join(root,'reports',`commerce-candidate-${width}-summary.png`),fullPage:true});
            await summary.getByRole('button',{name:'确认提交'}).click();
            const receipt=page.getByTestId('return-receipt').last();
            await receipt.waitFor({state:'visible'});
            console.log('receipt:',await receipt.innerText());
            await page.screenshot({path:path.join(root,'reports',`commerce-candidate-${width}-receipt.png`),fullPage:true});
            const receiptId=(await receipt.innerText()).match(/RT-[A-Z0-9]+/)[0];
            await page.reload();
            await page.getByRole('button',{name:'继续退货',exact:true}).last().click();
            await page.waitForTimeout(1800);
            console.log('resume after refresh:',await page.locator('body').innerText());
            const pageReceipts=page.getByTestId('return-receipt');
            console.log('page receipt count:',await pageReceipts.count());
            if(await pageReceipts.count()) console.log('page receipt after refresh:',await pageReceipts.last().innerText());
            await page.screenshot({path:path.join(root,'reports',`commerce-candidate-${width}-resume-after-refresh.png`),fullPage:true});
            const reread=await page.evaluate(async id => { const r=await fetch(`/api/returns/receipts/${id}`); return {status:r.status,body:await r.text()}; },receiptId);
            console.log('receipt after refresh:',JSON.stringify(reread));
            const other=await browser.newContext({viewport:{width,height}});
            const second=await other.newPage();
            await second.goto(`http://127.0.0.1:${port}/`);
            if(width===390) await second.getByRole('button',{name:'打开服务台导航'}).click();
            await second.getByRole('button',{name:'领取示例订单',exact:true}).click();
            await second.waitForTimeout(800);
            if(width===390) await second.keyboard.press('Escape');
            const otherInput=second.getByPlaceholder('输入你想咨询的售后问题…');
            await otherInput.fill(`查订单 ${recentOrder}`);
            await otherInput.press('Enter');
            await second.waitForTimeout(1500);
            console.log('other visitor query:',await second.locator('body').innerText());
            const deniedReceipt=await second.evaluate(async id => { const r=await fetch(`/api/returns/receipts/${id}`); return {status:r.status,body:await r.text()}; },receiptId);
            console.log('other visitor receipt:',JSON.stringify(deniedReceipt));
            await other.close();
          }
        } else console.log('purchase action unavailable');
      }
      await page.screenshot({path:path.join(root,'reports',`commerce-${version}-${width}.png`),fullPage:true});
      await context.close();
    }
  } finally { await browser.close(); }
}
main().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>{ for (const child of children) if(child.pid) spawnSync('taskkill',['/PID',String(child.pid),'/T','/F'],{windowsHide:true}); process.exit(process.exitCode || 0); });
