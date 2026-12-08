const assert = require('node:assert/strict')
const { chromium } = require('playwright')
const path = require('node:path')

async function main() {
  const browser = await chromium.launch({ headless: true, channel: 'msedge' })
  try {
    for (const width of [1280, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 844 } })
      const page = await context.newPage()
      const errors = []
      page.on('pageerror', error => errors.push(error.message))
      let slots = { low: ['A','A','A','A','A'], mid: ['B','B','C'], high: ['C'] }
      const player = { id: 'player', displayName: 'Tester', level: 1, gold: 100 }
      const character = { id: 'hero', name: '配置测试', attributeType: 'WATER', professionType: 'PHYSICAL_DPS', level: 1, equipment: {} }
      await page.addInitScript(player => {
        window.__GAMER_RUNTIME_CONFIG__ = { formalOnline: true, staticDemo: false, apiBase: window.location.origin }
        localStorage.setItem('gamer_online_current_session', JSON.stringify({ accessToken: 'online.' + btoa(JSON.stringify({ exp: 9999999999 })) + '.test', player }))
      }, player)
      await page.route('**/api/**', async route => {
        const pathname = new URL(route.request().url()).pathname
        let payload = {}
        if (pathname.endsWith('/profile')) payload = { player, characters: [character], inventory: [] }
        if (pathname.endsWith('/star-preview')) payload = { star: 1, multiplier: 1, owned: 0, required: 100 }
        if (pathname.endsWith('/progress')) payload = []
        if (pathname === '/api/dungeons') payload = { dungeons: [
          { dungeonId: 'water_type_single_001', name: '水属性经验本', dungeonType: 'SINGLE', attributeType: 'WATER', difficulty: 'normal', duration: 60, rewardPreview: { title: '经验结晶', main: '通关奖励' } },
          { dungeonId: 'water_type_team_001', name: '水属性团本', dungeonType: 'TEAM', attributeType: 'WATER', difficulty: 'normal', duration: 180 },
        ] }
        if (pathname.endsWith('/skills')) {
          if (route.request().method() === 'POST') slots = route.request().postDataJSON().skillSlots
          payload = { success: true, message: '技能配置已保存', skillSlots: slots, unlockedSkills: ['A','B','C'].map((logic, i) => ({ skillId: logic, name: `测试技能${i+1}`, logic, tier: ['LOW','MID','HIGH'][i], description: '测试', targetType: 'SINGLE' })) }
        }
        await route.fulfill({ contentType: 'application/json', body: JSON.stringify(payload) })
      })
      const openSkills = async () => {
        await page.goto('http://127.0.0.1:3017/#/characters')
        await page.locator('.character-card').first().click()
        const modal = page.locator('.character-detail-modal')
        assert(await modal.evaluate(el => getComputedStyle(el).backgroundColor === 'rgb(217, 233, 239)'))
        for (const selector of ['.modal-header', '.character-star-panel', '.detail-tabs', '.action-buttons']) {
          assert(await modal.locator(selector).evaluate(el => {
            const { backgroundColor, color } = getComputedStyle(el)
            return backgroundColor === 'rgba(255, 255, 255, 0.8)' && color === 'rgb(0, 0, 0)'
          }))
        }
        await modal.getByRole('button', { name: '装备', exact: true }).click()
        assert.equal(await modal.locator('.detail-section h3').evaluate(el => getComputedStyle(el).color), 'rgb(0, 0, 0)')
        await page.locator('.tab-btn').filter({ hasText: '技能' }).click()
        await page.getByLabel('槽位分配').waitFor()
        await page.locator('.skill-slot-group select').nth(8).waitFor()
      }
      await openSkills()
      const save = page.getByRole('button', { name: '保存技能配置', exact: true })
      const selectSlot = (tier, pos, id) => page.getByLabel(`${tier}第${pos}槽`, { exact: true }).selectOption(id)
      await selectSlot('底级别技能', 4, 'B')
      await selectSlot('底级别技能', 5, 'B')
      await selectSlot('中级别技能', 3, 'B')
      assert(await save.isEnabled())
      await selectSlot('高级别技能', 1, 'B')
      assert(await save.isDisabled())
      await selectSlot('高级别技能', 1, 'C')
      await selectSlot('底级别技能', 1, 'B')
      await selectSlot('中级别技能', 3, 'C')
      assert(await save.isDisabled())
      await selectSlot('底级别技能', 1, 'A')
      await selectSlot('中级别技能', 3, 'B')
      await save.click()
      await page.getByText('技能配置已保存', { exact: true }).waitFor()
      assert.deepEqual(slots, { low: ['A','A','A','B','B'], mid: ['B','B','B'], high: ['C'] })
      await page.reload()
      await openSkills()
      assert.equal(await page.getByLabel('槽位分配').inputValue(), '5/3/1')
      assert.equal(await page.getByLabel('中级别技能第3槽', { exact: true }).inputValue(), 'B')
      await page.getByLabel('槽位分配').selectOption('4/3/2')
      assert(await save.isEnabled())
      await page.getByLabel('槽位分配').selectOption('3/3/3')
      await selectSlot('中级别技能', 1, 'C')
      await selectSlot('中级别技能', 2, 'C')
      await selectSlot('高级别技能', 2, 'C')
      assert(await save.isDisabled())
      assert.equal(await page.locator('.skill-slot-group select').count(), 9)
      await page.screenshot({ path: path.join(process.env.TEMP, `gamer-skills-${width}.png`) })
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
      await page.goto('http://127.0.0.1:3017/#/dungeons')
      const checkArtwork = async (card) => {
        await card.waitFor()
        const img = card.locator('.dungeon-artwork')
        await img.evaluate(el => el.decode())
        assert(await img.evaluate(el => {
          const card = el.closest('.dungeon-card')
          return el.offsetWidth === card.clientWidth && el.offsetHeight === card.clientHeight
            && getComputedStyle(el).objectFit === 'cover'
            && [...card.querySelectorAll('.dungeon-header h3, .dungeon-type-badge, .dungeon-inline-reward, .dungeon-actions button, .locked-text')]
              .every(text => getComputedStyle(text).color === 'rgb(0, 0, 0)')
            && [...card.querySelectorAll('.dungeon-header, .dungeon-info, .dungeon-actions')]
              .every(panel => getComputedStyle(panel).backgroundColor === 'rgba(255, 255, 255, 0.8)')
        }))
      }
      const card = page.locator('.dungeon-card:not(.locked)').first()
      await checkArtwork(card)
      await card.screenshot({ path: path.join(process.env.TEMP, `gamer-dungeon-${width}.png`) })
      assert(await card.getByRole('button', { name: '开始挑战' }).isEnabled())
      await page.getByRole('button', { name: '20人专属材料本', exact: true }).click()
      const locked = page.locator('.dungeon-card.locked').first()
      await checkArtwork(locked)
      assert(await locked.getByText('未解锁', { exact: true }).isVisible())
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
      assert.deepEqual(errors, [])
      console.log(JSON.stringify({ width, duplicateSlots: true, reload: true, cardArtwork: true }))
      await context.close()
    }
  } finally { await browser.close() }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
