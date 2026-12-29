"""Offline. Provider, notification and clock are fixtures."""
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import install_watch as i  # noqa: E402
import supervisor as s  # noqa: E402
import watch as w  # noqa: E402

EXAMPLE = json.loads((Path(__file__).resolve().parent / "fleet.example.json").read_text())


class WatchTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.start = 1797562800
        self.now = self.start + 500
        self.cfg = dict(sha='b'*40, first=self.start, mode='live')
        self.rows = dict(self.cfg, alerts=[], at=self.now, hosts={host: dict(
            status='running', at=self.now, pressure=dict(diskPercent=55, inodePercent=45)
        ) for host in EXAMPLE['hosts']})
        # configure() sets module globals. Restore them for the other tests.
        for name in ('FLEET', 'COLLECTOR', 'HOSTS', 'ARTIFACTS', 'WATCH', 'STATE_KEY'):
            self.use(patch.object(s, name, getattr(s, name)))
        s.configure(json.loads(json.dumps(EXAMPLE)))
        self.use(patch.object(s, 'ROOT', self.home))
        self.use(patch.object(s, 'ARTIFACTS', self.home))
        self.use(patch.object(w.time, 'time', lambda: self.now))
        self.quota = self.use(patch.object(w, 'quota', return_value=284))
        self.inventory = self.use(patch.object(w, 'inventory', return_value={'alerts': []}))
        self.notify = self.use(patch.object(w, 'notify'))
        w.write(self.home / 'current/config.json', self.cfg)
        self.save()

    def use(self, mock):
        self.addCleanup(mock.stop)
        return mock.start()

    def save(self):
        w.write(self.home / 'health.json', self.rows)

    def tick(self):
        w.monitor()
        return w.read(self.home / 'watch.json')

    def test_placement_warnings_do_not_page(self):
        row = self.rows['hosts'][s.HOSTS[-1]]
        row['pressure'].update(diskPercent=89, inodePercent=80)
        self.save()
        self.assertFalse(self.tick()['alerts'])
        self.notify.assert_not_called()

    def test_pressure_needs_a_subsequent_cleanup_or_emergency(self):
        row = self.rows['hosts'][s.HOSTS[-1]]
        row.update(status='complete', started=self.start)
        row['pressure'].update(diskPercent=90, inodePercent=94)
        self.save()
        self.assertFalse(self.tick()['alerts'])
        row.update(started=self.now + 1, status='running')
        self.now += 10
        self.save()
        self.assertFalse(self.tick()['alerts'])
        row.update(status='complete')
        row['pressure'].update(diskPercent=89)
        self.save()
        self.assertEqual(len(self.tick()['alerts']), 1)
        self.notify.assert_called_once()
        row['pressure'].update(inodePercent=95)
        self.save()
        self.tick()
        self.tick()
        self.assertEqual(self.notify.call_count, 2)
        row.update(status='running')
        for amount in (94, 95):
            row['pressure'].update(inodePercent=amount)
            self.save()
            self.tick()
        self.assertEqual(self.notify.call_count, 2)
        row['pressure'].update(inodePercent=70, diskPercent=95)
        self.save()
        self.tick()
        self.assertEqual(self.notify.call_count, 3)

    def test_recovery_resets_pressure_and_reminders_are_not_periodic(self):
        row = self.rows['hosts'][s.HOSTS[0]]
        row['pressure']['diskPercent'] = 93
        self.save()
        self.assertTrue(self.tick()['pressureSince'])
        row['pressure']['diskPercent'] = 83
        self.save()
        self.assertFalse(self.tick()['pressureSince'])
        old = w.reconcile({}, {'collector': 'missing'}, self.now)
        old['collector']['sent'] = self.now
        self.assertEqual(w.reconcile(old, {'collector': 'missing'}, self.now + w.PERIOD), old)

    def test_missing_heartbeat_versus_interrupted(self):
        self.rows['hosts'][s.HOSTS[0]]['status'] = 'interrupted'
        self.rows['hosts'][s.HOSTS[1]]['status'] = 'collection-failed'
        self.save()
        self.assertEqual(len(self.tick()['alerts']), 2)
        self.notify.assert_called_once()
        self.now += 320
        self.tick()
        self.assertEqual(self.notify.call_count, 2)
        self.now += 900
        self.assertIn('collector', self.tick()['alerts'])

    def test_delayed_receipts_and_partial_actions(self):
        now = self.start + s.GRACE
        self.rows['at'] = now
        for row in self.rows['hosts'].values():
            row.update(at=now, status='complete')
        self.assertFalse(w.fleet(self.rows, self.cfg, now - 1))
        self.assertIn('slot/'+str(self.start), w.fleet(self.rows, self.cfg, now))
        root = self.home / self.cfg['sha'] / 'live' / s.stamp(self.start)
        w.write(root / 'summary.json', dict(complete=True, actionFailures=1))
        self.assertIn('actions/'+str(self.start), w.fleet(self.rows, self.cfg, now))
        w.write(root / 'summary.json', dict(complete=True, actionFailures=0))
        self.assertEqual(w.fleet(self.rows, self.cfg, now), {})

    def test_retry_id_stable_when_ack_lost_and_rearm_after_recovery(self):
        self.quota.return_value = 285
        self.notify.side_effect = TimeoutError()
        incident = self.tick()['incidents']['quota']
        self.assertTrue(incident['deliveryFailed'])
        self.notify.side_effect = None
        second = self.tick()['incidents']['quota']
        self.assertEqual(incident['id'], second['id'])
        self.assertEqual(self.tick()['incidents']['quota']['sent'], self.now)
        self.assertEqual(self.notify.call_count, 2)
        self.quota.return_value = 250
        self.now += 600
        self.assertNotIn('quota', self.tick()['incidents'])
        self.now += 600
        self.quota.return_value = 288
        self.assertNotEqual(self.tick()['incidents']['quota']['id'], incident['id'])

    def test_untrusted_provider_details_stay_local(self):
        self.inventory.return_value = {'alerts': ['injected-text']}
        self.quota.side_effect = ValueError("unsafe message")
        self.rows['alerts'] = ['unknown summary failed: injected-text']
        self.save()
        result = self.tick()
        self.assertEqual({k.split('/')[0] for k in result['alerts']}, {'summary', 'inventory', 'quota-read'})
        self.assertNotIn('injected-text', str(self.notify.call_args_list))
        self.assertNotIn('unsafe message', json.dumps(result))

    def test_each_provider_problem_has_a_separate_confirmation(self):
        self.inventory.return_value = {'alerts': ['existing', 'transient']}
        self.tick()
        self.notify.assert_not_called()
        self.now += 121
        self.inventory.return_value = {'alerts': ['existing', 'new']}
        self.tick()
        self.notify.assert_called_once()
        self.now += 121
        self.tick()
        self.assertEqual(self.notify.call_count, 2)
        self.assertNotIn('existing', str(self.notify.call_args_list))

    def test_optional_probes_can_be_absent(self):
        s.FLEET['watch'] = {'notify': EXAMPLE['watch']['notify']}
        w.configure_watch()
        self.assertEqual(self.tick()['alerts'], {})
        self.quota.assert_not_called()
        self.inventory.assert_not_called()

    def test_delivery_through_another_channel_does_not_count(self):
        self.quota.return_value = 285
        first = self.tick()['incidents']['quota']
        self.assertTrue(first['sent'])
        s.FLEET['watch']['notify']['channel'] = 'pager'
        self.assertNotEqual(self.tick()['incidents']['quota']['id'], first['id'])
        self.assertEqual(self.notify.call_count, 2)
        self.tick()
        self.assertEqual(self.notify.call_count, 2)


class DeliveryTest(unittest.TestCase):
    def test_only_a_short_fixed_line_reaches_the_command(self):
        with tempfile.TemporaryDirectory() as tmp:
            sink = Path(tmp) / 'sent'
            fleet = {'watch': {'notify': {'deliver': ['tee', str(sink)]}}}
            with patch.object(s, 'FLEET', fleet):
                w.notify({'id': 'a' * 32, 'message': 'team-a critical diskPercent 96%', 'since': 1})
                self.assertEqual(json.loads(sink.read_text()),
                                 {'id': 'a' * 32, 'alerts': ['team-a critical diskPercent 96%']})
                sink.unlink()
                for text in ('<@U1> hi', 'two\nlines', 'x' * 151):
                    with self.assertRaises(ValueError):
                        w.notify({'id': 'a' * 32, 'message': text})
                self.assertFalse(sink.exists())


class InstallTest(unittest.TestCase):
    def test_enable_needs_live_confirmed_cleanup_with_the_same_meaning(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name).resolve()
        now = int(i.time.time())
        cfg = {'sha': 'a' * 40, 'mode': 'live', 'first': 1}
        fleet = json.loads(json.dumps(EXAMPLE))
        active, release = home / 'active', home / 'release'
        for path in (active, release):
            s.write(path / 'supervisor.py', b'same')
            s.write(path / 'fleet.json', fleet)
        s.write(active / 'config.json', cfg)
        (home / 'current').symlink_to(active)
        with patch.multiple(s, HOME=home, ROOT=home, ARTIFACTS=home, WATCH=home / 'watch', FLEET=fleet,
                            COLLECTOR='main-host', HOSTS=tuple(fleet['hosts'])):
            (home / 'ops/services/enabled').mkdir(parents=True)
            keeper = home / 'ops/services/keeper.sh'
            s.write(keeper, b'')
            keeper.chmod(0o700)

            def confirm(**changes):
                s.write(home / 'health.json', {**cfg, 'at': now, 'hosts': dict.fromkeys(s.HOSTS), **changes})

            def refused(reason):
                with self.assertRaisesRegex(ValueError, reason):
                    i.enable(release)
                self.assertFalse((home / 'watch/current').is_symlink())

            confirm()
            s.write(release / 'verified', now - 1900)
            refused('stage again')
            s.write(release / 'verified', now)
            s.write(active / 'config.json', dict(cfg, mode='dry-run'))
            refused('not live')
            s.write(active / 'config.json', cfg)
            confirm(sha='b' * 40)
            refused('not confirmed')
            confirm()
            s.write(release / 'supervisor.py', b'other')
            refused('supervisor.py')
            s.write(release / 'supervisor.py', b'same')
            s.write(release / 'fleet.json', dict(fleet, artifacts='elsewhere'))
            refused('fleet.json')
            # A watcher-only release moves the pins and the alert settings.
            newer = json.loads(json.dumps(fleet))
            newer['source']['revision'] = 'c' * 40
            newer['watch']['quota']['critical'] = 280
            s.write(release / 'fleet.json', newer)
            i.enable(release)
            i.enable(release)
            self.assertEqual((home / 'watch/current').resolve(), release)
            link = home / 'ops/services/enabled/fleet-watch.sh'
            self.assertEqual(link.resolve(), home / 'watch/watch.sh')
            self.assertIn(str(home / 'watch') + '/current/watch.py', link.read_text())


if __name__ == '__main__':
    unittest.main()
