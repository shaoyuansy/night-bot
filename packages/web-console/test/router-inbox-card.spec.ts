import {test,expect} from '@playwright/test';
import {FIXTURE_TOKEN} from './preview.mjs';

test('Router right rail shows only unfinished inbox entries and expands in place',async({page})=>{
  const entries=Array.from({length:14},(_,i)=>({id:'fixture-'+i,kind:i===0?'ledger-gap':'message',
    createdAt:'2026-12-08T07:10:00.000Z',status:i===0?'processing':i===13?'held':'waiting',
    title:i===0?'Dataset 对接进度核对':`样例事项 ${i}`,...(i===0?{taskId:'dataset-fixture'}:{})}));
  await page.route('**/api/router/inbox-summary?*',request=>{
    const q=new URL(request.request().url()).searchParams;
    const offset=Number(q.get('offset')),limit=Number(q.get('limit')),status=q.get('status');
    const matching=status?entries.filter(x=>x.status===status):entries;
    return request.fulfill({json:{counts:{processing:1,waiting:12,held:1},total:14,
      items:matching.slice(offset,offset+limit),nextOffset:offset+limit<matching.length?offset+limit:null}});
  });
  await page.goto('/#/router?conversation=conversations%3Aroom-product');
  await page.getByLabel('访问令牌',{exact:true}).fill(FIXTURE_TOKEN);
  await page.getByRole('button',{name:'连接工作空间',exact:true}).click();
  const card=page.getByRole('region',{name:'收件箱 · 未处理完'});
  await expect(card.getByRole('listitem')).toHaveCount(3);
  await expect(card.getByRole('link',{name:'Dataset 对接进度核对'})).toHaveAttribute('href','#/tasks/dataset-fixture');
  await expect(card.getByRole('button',{name:'未接手 12'})).toBeVisible();
  if(process.env.ROUTER_INBOX_PREVIEW_PATH)await card.screenshot({path:process.env.ROUTER_INBOX_PREVIEW_PATH});
  await card.getByRole('button',{name:'展开更多'}).click();
  await expect(card.getByRole('listitem')).toHaveCount(10);
  await card.getByRole('button',{name:'下一页'}).click();
  await expect(card.getByRole('listitem')).toHaveCount(4);
  await card.getByRole('button',{name:'需核对 1'}).click();
  await expect(card.getByRole('listitem')).toHaveCount(1);
  await expect(card.getByText('样例事项 13')).toBeVisible();
  await expect(page).toHaveURL(/#\/router(?:\?|$)/);
});
