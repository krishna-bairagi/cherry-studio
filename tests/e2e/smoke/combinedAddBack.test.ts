import { type ElectronApplication, type Page, type TestInfo } from '@playwright/test'

import { createUniqueModelId } from '../../../src/shared/data/types/model'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { startMockChatServer } from '../../helpers/http/mockChatServer'
import { closeElectronApp, expect, launchSmokeElectron, test } from './fixtures/electron.fixture'
import { stickyWindow } from './utils/stickySmoke'
import { uiLocator } from './utils/uiLocator'

type Row = { id: string; name: string; agentId?: string | null }

const SEND = 'Add back and send'
const PASSAGE = 'Cherry blossoms bloom in spring.'

async function launch(testInfo: TestInfo): Promise<{ app: ElectronApplication; page: Page }> {
  const env = { ...process.env, NODE_ENV: 'development', CS_DEV_PROFILE_ROOT: testInfo.outputPath('profile') }
  Reflect.deleteProperty(env, 'ELECTRON_RENDERER_URL')
  const app = await launchSmokeElectron({ args: ['.'], env, timeout: 60_000 })
  const page = await stickyWindow(app)
  await page.waitForSelector('#root', { state: 'attached', timeout: 60_000 })
  await page.waitForFunction(() => Boolean(window.api?.preference && window.api?.dataApi && window.api?.ipcApi))
  await page.evaluate(async (version) => {
    await window.api.preference.setMultiple({
      'app.privacy.policy_version': version,
      'app.onboarding.provider_setup.status': 'skipped',
      'app.language': 'en-US',
      'topic.naming.enabled': false
    })
  }, LATEST_PRIVACY_POLICY_VERSION)
  await page.reload()
  await expect(uiLocator(page, 'app.shell').first()).toBeVisible({ timeout: 90_000 })
  return { app, page }
}

async function data(page: Page, path: string, method: 'GET' | 'POST' | 'PATCH' = 'GET', body?: unknown) {
  return page.evaluate(
    async ({ path, method, body }) => {
      const response = await window.api.dataApi.request({ id: crypto.randomUUID(), method, path, body })
      if (response.error) throw new Error(response.error.message)
      return response.data as any
    },
    { path, method, body }
  )
}

const ipc = (page: Page, route: string, input: unknown) =>
  page.evaluate(({ route, input }) => (window.api.ipcApi.request as any)(route, input), { route, input })
const agents = async (page: Page): Promise<Row[]> => (await data(page, '/agents')).items
const sessions = async (page: Page): Promise<Row[]> => (await data(page, '/agent-sessions')).items

test.setTimeout(300_000)

test('adding Cherry Assistant back continues a selection, a custom action and a Skill trial', async ({}, testInfo) => {
  const server = await startMockChatServer()
  const { app, page } = await launch(testInfo)
  const asked: string[] = []
  let open = true
  const answering = (async () => {
    while (open) {
      const request = await server.nextRequest(240_000).catch(() => null)
      if (!request) return
      asked.push(JSON.stringify(request.body.messages))
      request.complete('MOCK ANSWER')
    }
  })()
  const shot = async (target: Page, name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await target.screenshot({ path }).catch(() => undefined)
  }
  try {
    await data(page, '/providers', 'POST', {
      providerId: 'mock',
      name: 'Mock',
      defaultChatEndpoint: 'openai-chat-completions',
      endpointConfigs: { 'openai-chat-completions': { baseUrl: server.baseUrl } },
      apiKeys: [{ id: 'mock-key', key: 'mock-key', isEnabled: true }]
    })
    await data(page, '/providers/mock', 'PATCH', { isEnabled: true })
    await data(page, '/models', 'POST', [
      { providerId: 'mock', modelId: server.modelId, endpointTypes: ['openai-chat-completions'] }
    ])
    const initial = await agents(page)
    expect(initial).toHaveLength(1)
    const assistantId = initial[0].id
    await data(page, `/agents/${assistantId}`, 'PATCH', { model: createUniqueModelId('mock', server.modelId) })

    const archive = async () => {
      await ipc(page, 'ai.agent.delete', { agentId: assistantId, deleteSessions: true })
      expect(await agents(page)).toHaveLength(0)
    }
    const openSelection = async (actionItem: object): Promise<Page> => {
      const known = new Set(app.windows())
      await ipc(page, 'selection.process_action', { actionItem, isFullScreen: false })
      let found: Page | undefined
      await expect
        .poll(
          () => {
            found = app
              .windows()
              .filter((window) => /selection.*agent/i.test(window.url()))
              .sort((a, b) => Number(known.has(a)) - Number(known.has(b)))[0]
            return Boolean(found)
          },
          { timeout: 30_000 }
        )
        .toBe(true)
      return found!
    }
    const expectContinued = async (before: Row[], text: string) => {
      expect((await agents(page)).map((agent) => agent.id)).toEqual([assistantId])
      await expect.poll(() => asked.some((request) => request.includes(text)), { timeout: 45_000 }).toBe(true)
      const created = (await sessions(page)).filter((session) => !before.some((old) => old.id === session.id))
      expect(created.filter((session) => session.agentId === assistantId)).toHaveLength(1)
    }

    await test.step('built-in selection action', async () => {
      const before = await sessions(page)
      await archive()
      const selection = await openSelection({
        id: 'ask-agent',
        name: 'selection.action.builtin.ask_agent',
        enabled: true,
        isBuiltIn: true,
        icon: 'bot',
        selectedText: PASSAGE
      })
      const input = selection.locator('textarea, [contenteditable="true"]').first()
      await input.click()
      await input.pressSequentially('Translate this')
      await input.press('Enter')
      const addBack = selection.getByRole('button', { name: SEND })
      await expect(addBack).toBeVisible()
      expect(await agents(page)).toHaveLength(0)
      await shot(selection, 'selection-offer')
      await addBack.click()
      await expect(selection.getByText('MOCK ANSWER').first()).toBeVisible({ timeout: 60_000 })
      await shot(selection, 'selection-continued')
      await expectContinued(before, 'Translate this')
      expect(asked.some((request) => request.includes('Translate this') && request.includes(PASSAGE))).toBe(true)
      await ipc(selection, 'selection.dismiss_blurred_agent_window', 'close').catch(() => undefined)
    })

    await test.step('custom selection action', async () => {
      const before = await sessions(page)
      await archive()
      const selection = await openSelection({
        id: 'user-1',
        name: 'Vocabulary',
        enabled: true,
        isBuiltIn: false,
        runner: 'agent',
        prompt: 'Explain the word {{text}}',
        selectedText: 'ubiquity'
      })
      const addBack = selection.getByRole('button', { name: SEND })
      await expect(addBack).toBeVisible()
      expect(await agents(page)).toHaveLength(0)
      await addBack.click()
      await expect(selection.getByText('MOCK ANSWER').first()).toBeVisible({ timeout: 60_000 })
      await shot(selection, 'custom-continued')
      await expectContinued(before, 'ubiquity')
      await ipc(selection, 'selection.dismiss_blurred_agent_window', 'close').catch(() => undefined)
    })

    await test.step('Skill trial', async () => {
      const before = await sessions(page)
      await archive()
      const list = await data(page, '/skills')
      const skill: Row = (Array.isArray(list) ? list : list.items)[0]
      await ipc(page, 'navigation.open_route_in_main', { path: `/settings/skills/${skill.id}` })
      await page.getByRole('button', { name: 'Try now' }).filter({ visible: true }).first().click()
      const dialog = page.getByRole('dialog', { name: 'Cherry Assistant was removed' })
      await expect(dialog).toBeVisible()
      expect(await agents(page)).toHaveLength(0)
      await shot(page, 'skill-offer')
      await dialog.getByRole('button', { name: 'Add back and continue' }).click()
      await expect(dialog).toBeHidden()
      const composer = uiLocator(page, 'chat.composer').filter({ visible: true }).first()
      await expect(composer).toContainText(skill.name)
      await composer.locator('[contenteditable="true"]').first().click()
      await page.keyboard.press('End')
      await page.keyboard.type(' list my sessions')
      await page.keyboard.press('Enter')
      await expect(
        uiLocator(page, 'agent.view').filter({ visible: true }).getByText('MOCK ANSWER').first()
      ).toBeVisible({ timeout: 60_000 })
      await shot(page, 'skill-continued')
      await expectContinued(before, 'list my sessions')
    })
  } finally {
    open = false
    await closeElectronApp(app)
    await server.close()
    await answering.catch(() => undefined)
  }
})

test('Cherry Assistant can be archived in minimal mode', async ({}, testInfo) => {
  const { app, page } = await launch(testInfo)
  try {
    await page.evaluate(() => window.api.preference.set('ui.mode', 'minimal'))
    await page.reload()
    const [assistant] = await agents(page)
    const row = page.locator('button[data-dnd-row-control]').filter({ hasText: assistant.name, visible: true }).first()
    await expect(row).toBeVisible({ timeout: 60_000 })
    const box = (await row.boundingBox())!
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { button: 'right' })
    await page.getByRole('menuitem', { name: 'Archive', exact: true }).click()
    const dialog = page.getByRole('dialog').or(page.getByRole('alertdialog')).first()
    await expect(dialog).toBeVisible()
    await dialog.getByRole('button', { name: 'Archive', exact: true }).click()
    await expect.poll(async () => (await agents(page)).length).toBe(0)
    await expect(page.getByText('No agents yet', { exact: true }).filter({ visible: true })).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath('minimal-archived.png') }).catch(() => undefined)
  } finally {
    await closeElectronApp(app)
  }
})
