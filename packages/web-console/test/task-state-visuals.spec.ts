import {expect, test} from '@playwright/test';
import {FIXTURE_TOKEN} from './preview.mjs';

const states = [
 {id:'task-history-4', state:'not-running', label:'未在执行', color:'rgb(82, 96, 116)'},
 {id:'task-research', state:'running', label:'执行中', color:'rgb(29, 78, 216)'},
 {id:'task-inventory', state:'completed', label:'已完成', color:'rgb(22, 101, 52)'},
 {id:'task-summary', state:'delivered', label:'已交付', color:'rgb(87, 57, 172)'},
 {id:'task-review', state:'closed', label:'已关闭', color:'rgb(133, 79, 53)'},
];

test('task rows and overview use the same task-state labels, colors and icon shapes', async ({page}, info) => {
 await page.goto('/#/tasks');
 await page.getByLabel('访问令牌',{exact:true}).fill(FIXTURE_TOKEN);
 await page.getByRole('button',{name:'连接工作空间',exact:true}).click();
 const icons = new Map<string, string>();
 for (const {id,state,label,color} of states) {
  const row = page.locator('.task-table tbody tr').filter({has: page.locator(`a[href="#/tasks/${id}"]`)});
  const badge = row.locator(`.board-badge.task-state--${state}`);
  await expect(badge).toHaveText(label);
  await expect(badge).toHaveCSS('color',color);
  const glyph = row.locator(`.task-glyph.task-state--${state}`);
  await expect(glyph).toHaveCSS('color',color);
  await expect(glyph).toHaveCSS('background-color','rgb(247, 247, 247)');
  await expect(glyph).toHaveCSS('border-top-color','rgb(235, 235, 235)');
  const path = await glyph.locator('svg path').first().getAttribute('d');
  expect(path).toBeTruthy();
  icons.set(state,path!);
 }
 expect(new Set(icons.values()).size).toBe(states.length);
 await page.setViewportSize({width:1440,height:1140});
 await page.screenshot({path:info.outputPath('task-states-list.png')});

 for (const {id,state,label,color} of states) {
  await page.goto(`/#/tasks/${id}`);
  const badge = page.locator(`.task-summary-status .board-badge.task-state--${state}`);
  await expect(badge).toHaveText(label);
  await expect(badge).toHaveCSS('color',color);
  if (state !== 'running') await expect(badge.locator('svg path').first()).toHaveAttribute('d',icons.get(state)!);
  else await expect(badge.locator('svg')).toHaveCount(0);
 }
 await page.screenshot({path:info.outputPath('task-state-closed-detail.png')});
});
