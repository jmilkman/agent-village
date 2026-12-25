// village.local.json wins over village.config.json, and "~/" means the home folder.
const test = require('node:test'), assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const { execFileSync } = require('child_process')

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'village-config-'))
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }))
fs.copyFileSync(path.join(__dirname, '..', 'server.js'), path.join(TMP, 'server.js'))
const write = (f, dir) => fs.writeFileSync(path.join(TMP, f), JSON.stringify({ houses: [{ name: 'Home', dir }] }))

function houseDir() {
  const env = { ...process.env, HOME: '/home/someone' }
  delete env.VILLAGE_CONFIG
  const code = `
    const { server } = require(${JSON.stringify(path.join(TMP, 'server.js'))})
    server.listen(0, '127.0.0.1', async () => {
      const r = await fetch('http://127.0.0.1:' + server.address().port + '/api/state')
      console.log('DIR=' + (await r.json()).houses[0].dir); process.exit(0)
    })`
  return execFileSync(process.execPath, ['-e', code], { env, encoding: 'utf8', timeout: 20000 }).match(/DIR=(.*)/)[1]
}

test('defaults are used, with ~ expanded, until there is a local file', () => {
  write('village.config.json', '~/projects')
  assert.equal(houseDir(), '/home/someone/projects')
  write('village.local.json', '/srv/mine')
  assert.equal(houseDir(), '/srv/mine')
})
