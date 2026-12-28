"""#68: a director pairs a court tablet; the tablet scores its court without an account.

Real Worker and SPA sign-in against the local OAuth mock. Pairing by the typed code and by the QR code's link, only the
court's own screen, reload with and without internet, Remove with scores still waiting, and pairing again.
"""
import importlib.util
import json
import os
import subprocess
import urllib.request
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from ksm_app import CLIENT_SCHEMA, KsmApp
from ksm_browser import launch_chromium
from ksm_server import local_worker

ROOT = Path(__file__).resolve().parents[1]
SHOTS = os.environ.get('KSM_SHOTS')
_spec = importlib.util.spec_from_file_location('gc_courts', Path(__file__).resolve().parent / 'grand-champion-courts-test.py')
gc = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(gc)


def shot(page, name):
    if SHOTS:
        page.screenshot(path=f'{SHOTS}/{name}.png')


def main():
    mock = subprocess.Popen(['node', str(ROOT / 'tests/lib/mock-auth0.mjs')], cwd=ROOT, stdout=subprocess.PIPE, text=True)
    try:
        config = json.loads(mock.stdout.readline())
        with urllib.request.urlopen(config['issuer'] + 'test/token?email=admin@example.com') as r:
            admin = json.load(r)['token']
        variables = {'AUTH0_DOMAIN': config['issuer'], 'AUTH0_AUDIENCE': config['audience'], 'AUTH0_CLIENT_ID': config['clientId'], 'ADMIN_EMAILS': 'admin@example.com'}
        with local_worker(variables=variables) as base, sync_playwright() as p:
            browser = launch_chromium(p)
            problems = []
            api = p.request.new_context(base_url=base, extra_http_headers={'authorization': 'Bearer ' + admin, **CLIENT_SCHEMA, 'x-ksm-role': 'staff'})
            seed = gc.local_app(browser, [gc.division('Open', 'A', 'Aki', 'Ben', 'Cy', 'Di'), gc.division('Women', 'B', 'Cora', 'Dee', 'Ema', 'Flo')], problems)
            seed.page.evaluate('KSMTest.app.generatePools({validated:true})')
            payload = seed.page.evaluate('KSMTest.payload()')
            seed.close()
            payload['setup']['tName'] = 'Tablet Cup'
            created = api.post('/api/tournaments', data={'payload': payload, 'revision': 0})
            assert created.ok, created.text()
            tid = created.json()['tournamentId']
            assert api.post(f'/api/tournaments/{tid}/access', data={'email': 'director@example.com', 'role': 'director'}).ok
            record = lambda: api.get(f'/api/tournaments/{tid}').json()
            points = lambda div: [m.get('wp') or [] for m in record()['payload']['state']['allMatches'][div]]

            director = browser.new_context(viewport={'width': 1100, 'height': 900}).new_page()
            director.on('dialog', lambda d: d.accept())
            director.goto(base + f'/t/{tid}/setup')
            director.get_by_test_id('auth0-sign-in').click()
            director.get_by_label('Email').fill('director@example.com')
            director.get_by_role('button', name='Continue', exact=True).click()
            expect(director.get_by_test_id('account-role')).to_contain_text('Director', timeout=15000)
            director.goto(base + f'/t/{tid}/setup')
            panel = director.get_by_test_id('court-tablets')
            for details in director.locator('#setup details:not([open])').all():
                if details.locator('[data-testid=court-tablets]').count():
                    details.locator('summary').first.click()
            expect(panel).to_be_visible(timeout=15000)

            # Typed code, from the Library of a device nobody signed in to.
            panel.get_by_test_id('tablet-code-a').click()
            numbers = panel.get_by_test_id('tablet-code-numbers').inner_text()
            panel.scroll_into_view_if_needed(); shot(director, 'director-code')
            tablet = KsmApp.open_device(browser, base, 'tablet', problems, viewport={'width': 1024, 'height': 768}, service_workers='allow')
            page = tablet.page
            page.get_by_test_id('library-pair-tablet').click()
            page.get_by_test_id('pair-code').fill('000 000' if numbers != '000 000' else '111 111')
            page.get_by_test_id('pair-connect').click()
            expect(page.get_by_test_id('pair-tablet').get_by_role('alert')).to_contain_text('wrong')
            page.get_by_test_id('pair-code').fill(numbers); page.get_by_test_id('pair-name').fill('iPad 1')
            shot(page, 'tablet-code')
            page.get_by_test_id('pair-connect').click()
            strip = page.get_by_test_id('court-device-role')
            expect(strip).to_contain_text('COURT A · SCORING', timeout=20000)
            page.wait_for_url(f'**/t/{tid}/court/a')
            expect(page.locator('#score')).to_be_visible()
            shot(page, 'tablet-court')
            expect(panel.get_by_test_id('court-tablet')).to_contain_text('iPad 1', timeout=10000)
            expect(panel.get_by_test_id('tablet-code')).to_have_count(0)
            print('PASS a typed code opens the tablet on its court')

            for item in ('nav-setup', 'nav-registration', 'nav-courts', 'nav-overview', 'nav-results'):
                assert not page.get_by_test_id(item).is_visible(), item
            for view in ('setup', 'director', 'results', 'registration', 'print'):
                page.evaluate('v=>KSMTest.app.navigateTo(v)', view)
                assert tablet.visible_view() == ['score'], (view, tablet.visible_view())
            page.evaluate("KSMTest.app.chooseCourt('B')")
            assert page.evaluate("KSMTest.app.state.currentCourt") == 'A'
            for path in (f'/t/{tid}/court/b', f'/t/{tid}/setup', f'/t/{tid}/overview', '/'):
                page.goto(base + path, wait_until='domcontentloaded')
                expect(strip).to_contain_text('COURT A · SCORING', timeout=20000)
                expect(page.locator('#score')).to_be_visible()
                assert page.evaluate("KSMTest.app.state.currentCourt") == 'A', path
            print('PASS the tablet stays on its own court at every address')

            tablet.score_point('W', 'M')
            tablet.wait_for(lambda: ['M'] in [[x if isinstance(x, str) else x.get('type') or x.get('p') for x in w] for w in points('Open')] or any(points('Open')), message='the point is saved')
            assert record()['updatedBy']['role'] == 'court' and record()['updatedBy']['court'] == 'A'
            print('PASS a point scored on the tablet is saved')

            # A second tab and a TV on the tablet: the TV does not take the tablet's saved copy away.
            tab = page.context.new_page(); tab.goto(base + f'/t/{tid}/court/a', wait_until='domcontentloaded')
            expect(tab.get_by_test_id('court-device-role')).to_be_visible(timeout=20000)
            tv = page.context.new_page(); tv.goto(base + f'/t/{tid}/tv/a', wait_until='domcontentloaded')
            expect(tv.get_by_test_id('tournament-not-viewable')).to_be_visible(timeout=20000); tv.close()
            assert page.evaluate("id=>localStorage.getItem('ksm.tournament.record:'+id)", tid)

            # Without internet: reload, score, and the score goes out when it is back (a private tournament).
            page.wait_for_function('navigator.serviceWorker.controller !== null || navigator.serviceWorker.ready.then(()=>true)')
            page.reload(wait_until='domcontentloaded'); expect(strip).to_be_visible(timeout=20000)
            page.context.set_offline(True)
            page.reload(wait_until='domcontentloaded')
            expect(strip).to_contain_text('COURT A · SCORING', timeout=20000)
            expect(page.locator('#score')).to_be_visible()
            before = sum(map(len, points('Open')))
            tablet.score_point('R', 'K')
            page.wait_for_timeout(1500)
            page.context.set_offline(False)
            reds = lambda: sum(len(m.get('rp') or []) for m in record()['payload']['state']['allMatches']['Open'])
            tablet.wait_for(lambda: reds() == 1, timeout=40, message='the offline point is sent')
            assert sum(map(len, points('Open'))) == before
            print('PASS the tablet reloads and scores without internet')

            # Removed while a score waits: it stops, says so, keeps the score, and sends it when paired again.
            page.context.set_offline(True)
            tablet.score_point('R', 'D')  # at once: the queue may not hold it yet
            panel.get_by_role('button', name='Remove iPad 1 from Court A').click()
            expect(panel.get_by_test_id('court-tablet')).to_have_count(0)
            page.context.set_offline(False)
            expect(strip).to_have_count(0, timeout=40000)
            expect(page.get_by_test_id('tournament-not-viewable')).to_be_visible(timeout=20000)
            expect(tab.get_by_test_id('tournament-not-viewable')).to_be_visible(timeout=20000)
            assert tab.evaluate('document.body.classList.contains("ksm-spectator")'), 'the second tab still scores'
            tab.close()
            shot(page, 'tablet-removed')
            assert reds() == 1, 'a removed tablet saved'
            assert page.evaluate("localStorage.getItem('ksm.court-device.v1')") is None
            panel.get_by_test_id('tablet-code-a').click()
            page.get_by_test_id('tournament-not-viewable').get_by_role('button', name='Set up a court tablet').click()
            page.get_by_test_id('pair-code').fill(panel.get_by_test_id('tablet-code-numbers').inner_text())
            page.get_by_test_id('pair-connect').click()
            expect(strip).to_contain_text('COURT A · SCORING', timeout=20000)
            tablet.wait_for(lambda: reds() == 2, timeout=40, message='the kept score is sent after pairing again')
            print('PASS a removed tablet stops, and its waiting score survives until it is paired again')

            # The QR code's link, on a phone-sized device for the other court.
            with director.expect_response(lambda r: r.url.endswith('/court-devices') and r.request.method == 'POST') as made:
                panel.get_by_test_id('tablet-code-b').click()
            second = KsmApp.open_device(browser, base, 'second', problems, path='/#pair=' + made.value.json()['secret'], viewport={'width': 390, 'height': 800})
            expect(second.page.get_by_test_id('pair-tablet')).to_be_visible(timeout=20000)
            assert '#pair' not in second.page.url
            expect(second.page.get_by_test_id('pair-code')).to_have_count(0)
            second.page.get_by_test_id('pair-connect').click()
            expect(second.page.get_by_test_id('court-device-role')).to_contain_text('COURT B · SCORING', timeout=20000)
            assert second.page.evaluate('document.documentElement.scrollWidth <= innerWidth'), 'phone overflows'
            shot(second.page, 'phone-court-b')
            second.answers['Stop using this tablet'] = True
            second.page.get_by_test_id('court-device-menu').click()
            second.expect_dialog('Stop using this tablet', accept=True)
            second.page.get_by_test_id('court-device-leave').click()
            expect(second.page.get_by_test_id('library-pair-tablet')).to_be_visible(timeout=20000)
            print('PASS the QR code pairs, and a tablet can stop by itself')
            assert not problems, problems
            browser.close()
    finally:
        mock.terminate()


if __name__ == '__main__':
    main()
