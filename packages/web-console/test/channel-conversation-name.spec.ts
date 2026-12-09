import { test, expect, type Page } from '@playwright/test';
import { FIXTURE_TOKEN } from './preview.mjs';
import type { Channel, Conversation } from '../src/api';

const version = (letter: string) => letter.repeat(64);
// 飞书这类插件渠道：一个长连接下有多个会话，暂停后无法补拉。
const feishu = (): Channel => ({
  channelId: 'feishu', type: 'feishu', name: '飞书', enabled: true, writesAuthorized: false,
  savedVersion: version('a'), runningVersion: version('a'), liveApplied: true, connected: true, connectionState: 'ready',
  ingress: { supported: true, available: true, backfill: 'none', requestedPaused: false, state: 'receiving', errorCode: null },
});
const room: Conversation = { id: 'oc_room', channelId: 'feishu', type: 'chat-room', name: '测试群', customName: null };
const direct: Conversation = { id: 'ou_private', channelId: 'feishu', type: 'chat', name: '张三', customName: null };

async function setup(page: Page, items: Conversation[] = [room, direct]) {
  const state = { channel: feishu() };
  await page.route(/\/api\/channels$/, route => route.fulfill({ json: { items: [state.channel] } }));
  await page.route(/\/api\/conversations$/, route => route.fulfill({ json: { items } }));
  await page.goto('/#/channels');
  await page.getByLabel('访问令牌', { exact: true }).fill(FIXTURE_TOKEN);
  await page.getByRole('button', { name: '连接工作空间', exact: true }).click();
  await page.getByRole('button', { name: '渠道操作：feishu', exact: true }).waitFor();
  return { items, state };
}

test('插件渠道卡片可先选会话再改名，会话列表仍只有导航链接', async ({ page }) => {
  const { items } = await setup(page); const writes: unknown[] = [];
  await page.route(/\/api\/conversations\/[^/]+\/name$/, route => {
    const body = route.request().postDataJSON() as { name: string; expectedName: string | null };
    writes.push({ path: new URL(route.request().url()).pathname, body });
    const target = items.find(item => item.id === 'ou_private')!; target.name = body.name; target.customName = body.name;
    return route.fulfill({ json: { id: target.id, name: body.name } });
  });
  const list = page.locator('.conversation-list');
  await expect(list.getByRole('link', { name: /测试群/ })).toHaveAttribute('href', '#/channels/oc_room');
  await expect(list.getByRole('link', { name: /张三/ })).toHaveAttribute('href', '#/channels/ou_private');
  await expect(list.getByRole('button')).toHaveCount(0);
  const trigger = page.getByRole('button', { name: '渠道操作：feishu', exact: true });
  await trigger.click();
  const edit = page.getByRole('menuitem', { name: '编辑会话名称', exact: true });
  await expect(edit).toBeEnabled();
  await edit.click();
  const dialog = page.getByRole('dialog', { name: '编辑会话名称', exact: true });
  const field = dialog.getByLabel('会话名称', { exact: true });
  await expect(field).toBeFocused();
  await expect(field).toHaveValue('测试群');
  await dialog.getByLabel('会话', { exact: true }).click();
  await page.getByRole('option', { name: '张三 · 单聊', exact: true }).click();
  await expect(field).toHaveValue('张三');
  await field.fill('产品负责人');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(writes).toEqual([{ path: '/api/conversations/ou_private/name', body: { name: '产品负责人', expectedName: null } }]);
  await expect(list.getByRole('link', { name: /产品负责人/ })).toHaveAttribute('href', '#/channels/ou_private');
  await expect(list.getByRole('link', { name: /测试群/ })).toBeVisible();
  await expect(trigger).toBeFocused();
});

test('没有会话的插件渠道改名入口禁用，暂停确认说明无法补拉', async ({ page }) => {
  const { state } = await setup(page, []); let writes = 0;
  await page.route(/\/api\/channels\/.*ingress(?:\?.*)?$/, route => { writes++; state.channel = { ...feishu(), savedVersion: version('b'), ingress: { ...feishu().ingress!, requestedPaused: true, state: 'paused' } }; return route.fulfill({ json: { ok: true, changed: true, restartRequired: false, liveApplied: true, channel: state.channel } }); });
  const trigger = page.getByRole('button', { name: '渠道操作：feishu', exact: true });
  await trigger.click();
  await expect(page.getByRole('menuitem', { name: '编辑会话名称', exact: true })).toBeDisabled();
  await page.getByRole('menuitem', { name: '暂停接收', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '暂停接收？', exact: true });
  await expect(dialog).toContainText('暂停期间无法补拉，恢复只接收后续消息。');
  await dialog.getByRole('button', { name: '暂停接收', exact: true }).click();
  await expect(dialog).toHaveCount(0); expect(writes).toBe(1);
  await expect(page.locator('.channel-card-tag')).toHaveText('已暂停接收');
});
