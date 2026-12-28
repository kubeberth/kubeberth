#!/usr/bin/env python3
"""Hermetic installer/packaging tests: no real network, sudo or binary execution.
Run: python3 scripts/test_install.py [additional/install.sh ...]
"""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent.parent
INSTALLERS = [ROOT / 'install.sh'] + [Path(p).resolve() for p in sys.argv[1:]]

CURL = r'''#!/usr/bin/env python3
import hashlib,json,os,sys
from pathlib import Path
a=sys.argv[1:]
u=next(x for x in a if x.startswith('https://'))
out=Path(a[a.index('-o')+1])
s=os.environ['SCENARIO']
with open(os.environ['REQUEST_LOG'],'a') as f: f.write(u+'\n')
with open(os.environ['ARG_LOG'],'a') as f: f.write(json.dumps(a)+'\n')
if s in ('retry_once','http_retry') and Path(os.environ['REQUEST_LOG']).read_text().splitlines().count(u)==1:
    assert out.read_bytes()==b''
    out.write_bytes(b'partial download')
    print('503' if s=='http_retry' else '000',end='')
    sys.exit(22 if s=='http_retry' else 28)
if s=='budget': sys.exit(28)
assert a[0]=='-q' and a[a.index('--proto')+1]=='=https' and a[a.index('--proto-redir')+1]=='=https'
assert '-k' not in a and '-v' not in a
if s in ('blocked','tls') or (s=='redirect_blocked' and '/assets/' in u):
    print('simulated transport failure with suppressed diagnostic',file=sys.stderr)
    sys.exit(60 if s=='tls' else 7)
if s=='latest_api_limited' and u.startswith('https://api.github.com/'): sys.exit(22)
if s=='proxy_only' and not os.environ.get('HTTPS_PROXY'): sys.exit(7)
if s=='ghproxy' and not u.startswith('https://trusted.example/'): sys.exit(7)
if s=='mirror' and not u.startswith('https://mirror.example/releases/v1.0.2/'): sys.exit(7)
if s.startswith('api') or s=='redirect_blocked':
    if u.startswith('https://github.com/'): sys.exit(7)
binary=b'\x7fELF'+b'fixture executable header\n'
if s=='html': binary=b'<html>error</html>'
if u.startswith('https://api.github.com/') and ('/releases/latest' in u or '/releases/tags/' in u):
    tag='v1.0.2' if '/latest' in u else u.rsplit('/',1)[1]
    if s=='api_rc': tag='v1.1.0-rc.1'
    assets=[{'name':'kubeberth-linux-amd64','id':1},{'name':'sha256sums.txt','id':2},
            {'name':'kubeberth-linux-arm64','id':3}]
    if s=='api_duplicate': assets.append(assets[0])
    if s=='api_wrong_tag': tag='v9.9.9'
    if s=='api_bad_json': out.write_text('<html>blocked</html>'); sys.exit(0)
    out.write_text(json.dumps({'tag_name':tag,'draft':False,'prerelease':s=='api_rc' or ('-beta.' in tag and s!='api_beta_stable'),'assets':assets}))
else:
    assert 'Accept: application/octet-stream' in a
    if u.endswith('sha256sums.txt') or u.endswith('/assets/2'):
        digest=hashlib.sha256(binary).hexdigest()
        if s=='bad_hash': digest='0'*64
        text=''.join(digest+'  kubeberth-linux-'+arch+'\n' for arch in ('amd64','arm64'))
        if s=='duplicate': text+=digest+' *kubeberth-linux-amd64\n'
        if s=='invalid_duplicate': text+='invalid  kubeberth-linux-amd64\n'
        if s=='missing_sum': text=''
        out.write_text(text)
    else: out.write_bytes(binary)
'''

class InstallerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)
        self.bin = self.base / 'bin'
        self.bin.mkdir()
        for name, content in [('curl', CURL), ('uname', '#!/bin/sh\ncase "$1" in -s) echo Linux;; -m) echo x86_64;; esac\n')]:
            p=self.bin/name
            p.write_text(content)
            p.chmod(0o755)
        self.install = self.base/'installed'
        self.install.mkdir()
        (self.install/'kubeberth').write_bytes(b'old installation')
        self.log = self.base/'requests'
        self.env={k:v for k,v in os.environ.items() if not k.startswith('KUBEBERTH_') and k not in ('GH_PROXY','HTTPS_PROXY','https_proxy','ALL_PROXY','all_proxy')}
        self.env.update(PATH=str(self.bin)+os.pathsep+os.environ['PATH'], SCENARIO='direct',
                        REQUEST_LOG=str(self.log), ARG_LOG=str(self.base/'args'), KUBEBERTH_VERSION='v1.0.2', KUBEBERTH_INSTALL_DIR=str(self.install))

    def run_script(self, script, scenario='direct', success=True, **settings):
        env=dict(self.env,SCENARIO=scenario,**settings)
        result=subprocess.run(['sh',str(script)],env=env,capture_output=True,text=True,timeout=30)
        self.assertEqual(result.returncode==0,success,result.stdout+result.stderr)
        self.assertNotIn('simulated transport failure',result.stderr)
        if not success: self.assertEqual((self.install/'kubeberth').read_bytes(),b'old installation')
        return result

    def test_first_install_creates_missing_user_directories(self):
        refused = self.bin / 'sudo'
        refused.write_text('#!/bin/sh\nexit 70\n')
        refused.chmod(0o755)
        for n, script in enumerate(INSTALLERS):
            with self.subTest(script=script):
                destination = self.base / ('personal path ' + str(n)) / '.local' / 'bin'
                self.run_script(script, KUBEBERTH_INSTALL_DIR=str(destination))
                binary = destination / 'kubeberth'
                self.assertTrue(binary.read_bytes().startswith(b'\x7fELF'))
                self.assertTrue(os.access(binary, os.X_OK))
                self.assertEqual(list(destination.iterdir()), [binary])

    def test_invalid_install_path_is_rejected_without_sudo(self):
        marker = self.base / 'elevated'
        refused = self.bin / 'sudo'
        refused.write_text('#!/bin/sh\ntouch "$SUDO_MARKER"\nexit 70\n')
        refused.chmod(0o755)
        self.env['SUDO_MARKER'] = str(marker)
        file_path = self.base / 'ordinary-file'
        file_path.write_text('retain')
        parent = self.base / 'parent'
        child = parent / 'kubeberth'
        child.mkdir(parents=True)
        for script in INSTALLERS:
            for dest in (file_path, parent):
                with self.subTest(script=script, target=dest):
                    self.run_script(script, success=False, KUBEBERTH_INSTALL_DIR=str(dest))
                    self.assertFalse(marker.exists())
                    self.assertEqual(file_path.read_text(), 'retain')
                    self.assertEqual(list(child.iterdir()), [])

    def test_default_uses_the_published_stable_tag(self):
        tag = 'v0.1.2-beta.1'
        self.env.pop('KUBEBERTH_VERSION', None)
        for script in INSTALLERS:
            for scenario, settings, expected in (
                ('direct', {}, f'github.com/kubeberth/kubeberth/releases/download/{tag}/'),
                ('api_forced', {'KUBEBERTH_DOWNLOAD_MODE':'api'}, f'/releases/tags/{tag}'),
                ('direct', {'KUBEBERTH_RELEASE_BASE':'https://mirror.example/releases'}, f'mirror.example/releases/{tag}/'),
                ('direct', {'KUBEBERTH_VERSION':'v0.1.1'}, 'github.com/kubeberth/kubeberth/releases/download/v0.1.1/'),
                ('direct', {'KUBEBERTH_VERSION':'v0.1.0'}, 'github.com/kubeberth/kubeberth/releases/download/v0.1.0/'),
            ):
                with self.subTest(script=script, scenario=scenario, expected=expected):
                    if self.log.exists():
                        self.log.unlink()
                    self.run_script(script, scenario, **settings)
                    requests = self.log.read_text()
                    self.assertIn(expected, requests)
                    self.assertNotIn('/latest', requests)
                    (self.install/'kubeberth').write_bytes(b'old installation')
            self.run_script(script, 'api_beta_stable', success=False, KUBEBERTH_VERSION='v0.1.0-beta.6', KUBEBERTH_DOWNLOAD_MODE='api')

    def test_network_success_paths(self):
        for script in INSTALLERS:
            for scenario,settings in [('direct',{}),('latest_api_limited',{'KUBEBERTH_VERSION':'latest'}),('api_fallback',{}),('api_forced',{'KUBEBERTH_DOWNLOAD_MODE':'api'}),
                ('api_latest',{'KUBEBERTH_VERSION':'latest'}),('ghproxy',{'GH_PROXY':'https://trusted.example'}),
                ('ghproxy',{'GH_PROXY':'https://trusted.example/','KUBEBERTH_VERSION':'latest'}),
                ('mirror',{'KUBEBERTH_RELEASE_BASE':'https://mirror.example/releases/'}),
                ('proxy_only',{'HTTPS_PROXY':'http://forward.example:8080'})]:
                with self.subTest(script=script,scenario=scenario):
                    if self.log.exists(): self.log.unlink()
                    self.run_script(script,scenario,**settings)
                    if scenario in ('ghproxy','latest_api_limited'):
                        self.assertNotIn('api.github.com', self.log.read_text())
                    self.assertTrue((self.install/'kubeberth').read_bytes().startswith(b'\x7fELF'))
                    (self.install/'kubeberth').write_bytes(b'old installation')

    def test_reject_failed_downloads_metadata_and_checksums(self):
        for script in INSTALLERS:
            for scenario in ('blocked','tls','redirect_blocked','bad_hash','duplicate','invalid_duplicate','missing_sum','html','api_duplicate','api_wrong_tag','api_bad_json','api_rc'):
                with self.subTest(script=script,scenario=scenario):
                    settings={'KUBEBERTH_VERSION':'latest'} if scenario=='api_rc' else {}
                    self.run_script(script,scenario,success=False,**settings)

    def test_offline_no_network_and_integrity(self):
        for script in INSTALLERS:
            bundle=self.base/('bundle-'+str(INSTALLERS.index(script)))
            self.run_script(script,KUBEBERTH_DOWNLOAD_DIR=str(bundle))
            self.log.unlink()
            self.run_script(script,'blocked',KUBEBERTH_OFFLINE_DIR=str(bundle),KUBEBERTH_VERSION='latest')
            self.assertFalse(self.log.exists())
            (self.install/'kubeberth').write_bytes(b'old installation')
            self.run_script(script,'blocked',success=False,KUBEBERTH_OFFLINE_DIR=str(bundle),KUBEBERTH_VERSION='v1.0.3')
            (bundle/'release-version.txt').write_text('v1.1.0-rc.1\n')
            self.run_script(script,'blocked',success=False,KUBEBERTH_OFFLINE_DIR=str(bundle),KUBEBERTH_VERSION='latest')
            (bundle/'release-version.txt').write_text('v1.0.2\n')
            (bundle/'kubeberth-linux-amd64').write_bytes(b'corrupt')
            self.run_script(script,'blocked',success=False,KUBEBERTH_OFFLINE_DIR=str(bundle))

    def test_latest_bundle_works_without_api(self):
        archive=self.base/'latest.tar.gz'
        env=dict(self.env, SCENARIO='latest_api_limited')
        result=subprocess.run(['sh',str(ROOT/'scripts/package-offline.sh'),'linux','amd64','latest',str(archive)],env=env,capture_output=True,text=True,timeout=30)
        self.assertEqual(result.returncode,0,result.stdout+result.stderr)
        self.assertNotIn('api.github.com',self.log.read_text())
        with tarfile.open(archive) as t:
            self.assertEqual(t.extractfile('kubeberth-offline/release-version.txt').read(),b'latest\n')
            t.extractall(self.base,filter='data')
        self.log.unlink()
        self.run_script(self.base/'kubeberth-offline/install-offline.sh','blocked')
        self.assertFalse(self.log.exists())

    def test_bounded_transient_retries_and_configuration(self):
        for script in INSTALLERS:
            for scenario in ('retry_once','http_retry'):
                with self.subTest(script=script,scenario=scenario):
                    if self.log.exists(): self.log.unlink()
                    (self.base/'args').write_text('')
                    self.run_script(script,scenario,KUBEBERTH_DOWNLOAD_RETRIES='1',KUBEBERTH_RETRY_DELAY='0',
                                    KUBEBERTH_CONNECT_TIMEOUT='15',KUBEBERTH_DOWNLOAD_TIMEOUT='4800',
                                    KUBEBERTH_TOTAL_TIMEOUT='5400',KUBEBERTH_SPEED_TIME='30',KUBEBERTH_SPEED_LIMIT='512')
                    self.assertEqual(len(self.log.read_text().splitlines()),4)
                    for line in (self.base/'args').read_text().splitlines():
                        args=json.loads(line)
                        for flag,value in [('--connect-timeout','15'),('--max-time','4800'),('--speed-time','30'),('--speed-limit','512')]:
                            self.assertEqual(args[args.index(flag)+1],value)
                    (self.install/'kubeberth').write_bytes(b'old installation')

    def test_retry_exhaustion_and_tls_not_retried(self):
        for script in INSTALLERS:
            for scenario,extra,count in [('blocked',{'KUBEBERTH_DOWNLOAD_RETRIES':'2'},3),
                                         ('tls',{'KUBEBERTH_DOWNLOAD_RETRIES':'3'},1),
                                         ('retry_once',{},1)]:
                with self.subTest(script=script,scenario=scenario):
                    if self.log.exists(): self.log.unlink()
                    self.run_script(script,scenario,success=False,KUBEBERTH_RELEASE_BASE='https://mirror.example/releases',
                                    KUBEBERTH_RETRY_DELAY='0',**extra)
                    self.assertEqual(len(self.log.read_text().splitlines()),count)

    def test_total_budget_caps_requests_and_stops_fallback(self):
        date=self.bin/'date'
        date.write_text("#!/usr/bin/env python3\nfrom pathlib import Path\np=Path(__file__).parent/'clock-count'\nn=int(p.read_text()) if p.exists() else 0\np.write_text(str(n+1))\nprint(100+n*2)\n")
        date.chmod(0o755)
        for script in INSTALLERS:
            for p in (self.bin/'clock-count',self.log,self.base/'args'):
                if p.exists(): p.unlink()
            self.run_script(script,'budget',success=False,KUBEBERTH_TOTAL_TIMEOUT='3',
                            KUBEBERTH_DOWNLOAD_RETRIES='1',KUBEBERTH_RETRY_DELAY='0')
            self.assertEqual(len(self.log.read_text().splitlines()),1)
            args=json.loads((self.base/'args').read_text())
            self.assertEqual(args[args.index('--max-time')+1],'1')

    def test_input_validation(self):
        for script in INSTALLERS:
            for settings in ({'GH_PROXY':'http://insecure.example'}, {'KUBEBERTH_VERSION':'../bad'},
                             {'KUBEBERTH_RELEASE_BASE':'file:///tmp'}, {'KUBEBERTH_DOWNLOAD_MODE':'invalid'},
                             {'KUBEBERTH_CONNECT_TIMEOUT':'0'}, {'KUBEBERTH_DOWNLOAD_TIMEOUT':'-1'},
                             {'KUBEBERTH_TOTAL_TIMEOUT':'99999999999999999'}, {'KUBEBERTH_DOWNLOAD_RETRIES':'4'},
                             {'KUBEBERTH_RETRY_DELAY':'31'}, {'KUBEBERTH_SPEED_TIME':'08'}, {'KUBEBERTH_SPEED_LIMIT':'0'}):
                self.run_script(script,success=False,**settings)

    def test_bundle_cross_target_and_offline_install(self):
        archive=self.base/'bundle.tar.gz'
        helper=ROOT/'scripts/package-offline.sh'
        result=subprocess.run(['sh',str(helper),'linux','arm64','v1.1.0-rc.1',str(archive)],env=self.env,capture_output=True,text=True,timeout=30)
        self.assertEqual(result.returncode,0,result.stdout+result.stderr)
        with tarfile.open(archive) as t:
            self.assertIn('kubeberth-offline/kubeberth-linux-arm64',t.getnames())
            self.assertIn('kubeberth-offline/install.sh',t.getnames())
        # Host fixture is amd64, so produce its matching bundle and install without curl.
        archive2=self.base/'host.tar.gz'
        result=subprocess.run(['sh',str(helper),'linux','amd64','v1.1.0-rc.1',str(archive2)],env=self.env,capture_output=True,text=True,timeout=30)
        self.assertEqual(result.returncode,0,result.stdout+result.stderr)
        with tarfile.open(archive2) as t: t.extractall(self.base,filter='data')
        self.log.unlink()
        self.run_script(self.base/'kubeberth-offline/install-offline.sh','blocked')
        self.assertFalse(self.log.exists())
        before=archive2.read_bytes()
        result=subprocess.run(['sh',str(helper),'linux','amd64','latest',str(archive2)],env=self.env,capture_output=True)
        self.assertNotEqual(result.returncode,0)
        self.assertEqual(before,archive2.read_bytes())

    def test_post_install_instructions_quoting_and_path(self):
        # 1. Directory with space + single quote, NOT in PATH, plus relative dir check
        tricky_rel = Path("dir with space's/bin")
        tricky_abs = (self.base / tricky_rel).resolve()
        env = dict(self.env, MOCK_SCENARIO='ok', KUBEBERTH_INSTALL_DIR=str(tricky_rel), KUBEBERTH_VERSION='v1.1.0')
        res = subprocess.run(['sh', str(ROOT / 'install.sh')], cwd=self.base, env=env, capture_output=True, text=True, timeout=30)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        out = res.stdout
        expected_bin = f"{tricky_abs}/kubeberth"
        expected_quoted_bin = "'" + expected_bin.replace("'", "'\\''") + "'"
        expected_quoted_dir = "'" + str(tricky_abs).replace("'", "'\\''") + "'"
        self.assertIn(f"Binary / 安装路径: {expected_bin}", out)
        self.assertIn(f'  export PATH={expected_quoted_dir}:"$PATH"', out)
        self.assertIn(f"  {expected_quoted_bin} serve --addr 127.0.0.1:8080 --public-url http://127.0.0.1:8080", out)
        self.assertIn(f"  {expected_quoted_bin} init-cluster --dry-run", out)
        self.assertIn('https://kubeberth.github.io/guide/quickstart#empty-host', out)
        # Every printed command line must be valid POSIX shell syntax (no eval/injection).
        cmd_lines = [line.strip() for line in out.splitlines() if line.startswith('  ') and not line.strip().startswith('Guide')]
        self.assertGreaterEqual(len(cmd_lines), 3)
        for line in cmd_lines:
            chk = subprocess.run(['sh', '-n'], input=line + '\n', text=True, capture_output=True, timeout=10)
            self.assertEqual(chk.returncode, 0, f'invalid shell command: {line} ({chk.stderr})')

        # 2. When install dir IS already in PATH, omit the temporary export PATH hint
        in_path_dir = self.base / 'already-in-path'
        env_in_path = dict(self.env, PATH=f"{in_path_dir}:{self.env['PATH']}", MOCK_SCENARIO='ok', KUBEBERTH_INSTALL_DIR=str(in_path_dir), KUBEBERTH_VERSION='v1.1.0')
        res2 = subprocess.run(['sh', str(ROOT / 'install.sh')], cwd=self.base, env=env_in_path, capture_output=True, text=True, timeout=30)
        self.assertEqual(res2.returncode, 0, res2.stdout + res2.stderr)
        self.assertNotIn('export PATH=', res2.stdout)
        self.assertIn(f"'{in_path_dir.resolve()}/kubeberth' serve --addr 127.0.0.1:8080", res2.stdout)
        self.assertIn(f"'{in_path_dir.resolve()}/kubeberth' init-cluster --dry-run", res2.stdout)

    def _server_env(self, uid='0', os_name='Linux', curl_script=None):
        s_bin = self.base / f'srv-bin-{uid}-{os_name}'
        s_bin.mkdir(exist_ok=True)
        (s_bin / 'id').write_text(f'#!/bin/sh\necho {uid}\n')
        (s_bin / 'id').chmod(0o755)
        (s_bin / 'uname').write_text(f'#!/bin/sh\ncase "$1" in -s) echo {os_name};; -m) echo x86_64;; esac\n')
        (s_bin / 'uname').chmod(0o755)
        (s_bin / 'curl').write_text(curl_script if curl_script is not None else CURL)
        (s_bin / 'curl').chmod(0o755)
        env = {k: v for k, v in os.environ.items() if not k.startswith('KUBEBERTH_') and k not in ('GH_PROXY', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy')}
        env.update(
            PATH=str(s_bin) + os.pathsep + os.environ['PATH'],
            SCENARIO='direct',
            REQUEST_LOG=str(self.log),
            ARG_LOG=str(self.base / 'args'),
            TMPDIR=str(self.base),
        )
        return env

    def test_server_mode_conflicts_and_single_language_errors(self):
        env_root = self._server_env(uid='0', os_name='Linux')
        # Unknown/conflicting flags (EN default)
        for bad_args in (
            ['--unknown-flag'],
            ['unexpected-pos'],
            ['--server', '--binary-only'],
            ['--only-control-plane', '--with-cluster'],
            ['--with-cluster', '--kubeconfig', '/etc/rancher/k3s/k3s.yaml'],
            ['--only-control-plane', '--kubeconfig', '/etc/rancher/k3s/k3s.yaml'],
            ['--kubeconfig'],
            ['--kubeconfig='],
            ['--kubeconfig', '--dry-run'],
            ['--kubeconfig=--dry-run'],
            ['--public-host'],
            ['--public-host='],
            ['--public-host', '--dry-run'],
            ['--public-host=--with-cluster'],
            ['--kubeconfig', '/a', '--kubeconfig=/b'],
            ['--public-host', 'a.example', '--public-host=b.example'],
            ['--binary-only', '--dry-run'],
            ['--binary-only', '--with-cluster'],
        ):
            with self.subTest(lang='en', args=bad_args):
                res = subprocess.run(['sh', str(ROOT / 'install.sh'), *bad_args], env=env_root, capture_output=True, text=True, timeout=30)
                self.assertNotEqual(res.returncode, 0, res.stdout + res.stderr)
                self.assertFalse(any('\u4e00' <= ch <= '\u9fff' for ch in res.stderr), f'Chinese leaked into EN error: {res.stderr}')

        # Same error paths with --cn must be Chinese only (no English sentences)
        for bad_args in (
            ['--unknown-flag', '--cn'],
            ['--cn', '--server', '--binary-only'],
            ['--cn', '--only-control-plane', '--with-cluster'],
            ['--cn', '--kubeconfig'],
            ['--cn', '--kubeconfig', '--dry-run'],
            ['--public-host', '--cn'],
        ):
            with self.subTest(lang='zh', args=bad_args):
                res = subprocess.run(['sh', str(ROOT / 'install.sh'), *bad_args], env=env_root, capture_output=True, text=True, timeout=30)
                self.assertNotEqual(res.returncode, 0, res.stdout + res.stderr)
                self.assertTrue(any('\u4e00' <= ch <= '\u9fff' for ch in res.stderr), f'Expected Chinese error: {res.stderr}')
                self.assertNotIn('Unknown option', res.stderr)
                self.assertNotIn('Conflicting', res.stderr)
                self.assertNotIn('Invalid argument', res.stderr)

        # Incompatible legacy env vars with explicit --server or --cn must fail (never silently ignore or downgrade)
        for flag_set, expect_zh in ((['--server'], False), (['--cn'], True)):
            for env_key, env_val in (
                ('KUBEBERTH_INSTALL_DIR', str(self.install)),
                ('KUBEBERTH_DOWNLOAD_DIR', str(self.base / 'dl')),
                ('KUBEBERTH_OFFLINE_DIR', str(self.base / 'off')),
                ('KUBEBERTH_RELEASE_BASE', 'https://mirror.example/releases'),
                ('GH_PROXY', 'https://trusted.example'),
                ('KUBEBERTH_VERSION', 'v0.1.1'),
                ('KUBEBERTH_VERSION', 'latest'),
                ('KUBEBERTH_REPO', 'other/kubeberth'),
            ):
                with self.subTest(flags=flag_set, conflict_env=env_key, env_val=env_val):
                    e = dict(env_root)
                    e[env_key] = env_val
                    res = subprocess.run(['sh', str(ROOT / 'install.sh'), *flag_set], env=e, capture_output=True, text=True, timeout=30)
                    self.assertNotEqual(res.returncode, 0)
                    has_zh = any('\u4e00' <= ch <= '\u9fff' for ch in res.stderr)
                    self.assertEqual(has_zh, expect_zh, f'wrong language stderr for {flag_set}/{env_key}: {res.stderr}')

        # --cn server mode rejects custom KUBEBERTH_DOWNLOAD_MODE=api
        e_mode = dict(env_root, KUBEBERTH_DOWNLOAD_MODE='api')
        res_mode = subprocess.run(['sh', str(ROOT / 'install.sh'), '--cn'], env=e_mode, capture_output=True, text=True, timeout=30)
        self.assertNotEqual(res_mode.returncode, 0)
        self.assertTrue(any('\u4e00' <= ch <= '\u9fff' for ch in res_mode.stderr))

        # Non-server mode fail() must stay English even when passed two-language args
        res_ns = self.run_script(ROOT / 'install.sh', success=False, KUBEBERTH_VERSION='not-a-version')
        self.assertFalse(any('\u4e00' <= ch <= '\u9fff' for ch in res_ns.stderr), f'Chinese leaked into non-server fail(): {res_ns.stderr}')
        self.assertIn('Invalid release version', res_ns.stderr)

        # Non-Linux & non-root explicit --server must be rejected
        res_mac = subprocess.run(['sh', str(ROOT / 'install.sh'), '--server'], env=self._server_env(uid='0', os_name='Darwin'), capture_output=True, text=True, timeout=30)
        self.assertNotEqual(res_mac.returncode, 0)
        res_user = subprocess.run(['sh', str(ROOT / 'install.sh'), '--server'], env=self._server_env(uid='1000', os_name='Linux'), capture_output=True, text=True, timeout=30)
        self.assertNotEqual(res_user.returncode, 0)

    def test_server_mode_checksum_failure_never_executes(self):
        env_root = self._server_env(uid='0', os_name='Linux')
        for scenario, args, expect_zh in (
            ('bad_hash', ['--cn', '--dry-run'], True),
            ('missing_sum', ['--cn', '--dry-run'], True),
            ('html', ['--dry-run'], False),
            ('blocked', ['--cn', '--dry-run'], True),
        ):
            with self.subTest(scenario=scenario, args=args):
                if self.log.exists():
                    self.log.unlink()
                e = dict(env_root, SCENARIO=scenario)
                res = subprocess.run(['sh', str(ROOT / 'install.sh'), *args], env=e, capture_output=True, text=True, timeout=30)
                self.assertNotEqual(res.returncode, 0)
                if expect_zh:
                    self.assertIn('cnb.cool/kubeberth/releases/-/releases/download/v0.1.2-beta.1/', self.log.read_text())
                    self.assertTrue(any('\u4e00' <= ch <= '\u9fff' for ch in res.stderr), res.stderr)
                    self.assertNotIn('original installation preserved', res.stderr)
                else:
                    self.assertIn('github.com/kubeberth/kubeberth/releases/download/v0.1.2-beta.1/', self.log.read_text())
                    self.assertFalse(any('\u4e00' <= ch <= '\u9fff' for ch in res.stderr), res.stderr)

    def test_server_mode_handoff_argv_and_temp_cleanup(self):
        # Create a mock executable script that records argv and exit code.
        # On macOS we cannot exec ELF binaries directly, so copy install.sh inside tmp
        # and adjust only the Linux magic pattern for this argv-handoff verification.
        handoff_log = self.base / 'handoff-argv.json'
        mock_bin = (
            '#!/usr/bin/env python3\n'
            'import json, os, sys\n'
            'from pathlib import Path\n'
            'stdin_data = sys.stdin.read()\n'
            'Path(os.environ["HANDOFF_LOG"]).write_text(json.dumps({"argv": sys.argv[1:], "exe": sys.argv[0], "stdin": stdin_data}))\n'
            'rc = int(os.environ.get("MOCK_HOST_RC", "0"))\n'
            'sys.exit(rc)\n'
        ).encode('utf-8')
        mock_curl = f'''#!/usr/bin/env python3
import hashlib, os, sys
from pathlib import Path
a = sys.argv[1:]
u = next(x for x in a if x.startswith('https://'))
out = Path(a[a.index('-o') + 1])
with open(os.environ['REQUEST_LOG'], 'a') as f:
    f.write(u + '\\n')
data = {mock_bin!r}
if u.endswith('sha256sums.txt'):
    d = hashlib.sha256(data).hexdigest()
    out.write_text(f"{{d}}  kubeberth-linux-amd64\\n{{d}}  kubeberth-linux-arm64\\n")
else:
    out.write_bytes(data)
'''
        patched_script = self.base / 'install-handoff-check.sh'
        src = (ROOT / 'install.sh').read_text()
        self.assertIn('linux:7f454c46', src)
        patched_script.write_text(src.replace('linux:7f454c46', 'linux:23212f75', 1))
        patched_script.chmod(0o755)

        env_root = self._server_env(uid='0', os_name='Linux', curl_script=mock_curl)
        env_root['HANDOFF_LOG'] = str(handoff_log)

        cases = [
            (['--cn'], 'cnb.cool/kubeberth/releases/-/releases/download/v0.1.2-beta.1/', ['install-host', '--cn']),
            (['--cn', '--with-cluster', '--public-host', '203.0.113.10', '--dry-run'],
             'cnb.cool/kubeberth/releases/-/releases/download/v0.1.2-beta.1/',
             ['install-host', '--cn', '--with-cluster', '--public-host', '203.0.113.10', '--dry-run']),
            (['--only-control-plane', '--dry-run'],
             'github.com/kubeberth/kubeberth/releases/download/v0.1.2-beta.1/',
             ['install-host', '--only-control-plane', '--dry-run']),
            (['--kubeconfig', '/etc/rancher/k3s/k3s.yaml'],
             'github.com/kubeberth/kubeberth/releases/download/v0.1.2-beta.1/',
             ['install-host', '--kubeconfig', '/etc/rancher/k3s/k3s.yaml']),
            ([], 'github.com/kubeberth/kubeberth/releases/download/v0.1.2-beta.1/', ['install-host']),
        ]
        for args, expected_url, expected_argv in cases:
            with self.subTest(args=args):
                for p in (self.log, handoff_log):
                    if p.exists():
                        p.unlink()
                res = subprocess.run(['sh', str(patched_script), *args], env=env_root, capture_output=True, text=True, timeout=30)
                self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
                self.assertIn(expected_url, self.log.read_text())
                rec = json.loads(handoff_log.read_text())
                self.assertEqual(rec['argv'], expected_argv)
                self.assertEqual(rec['stdin'], '')
                # Root server mode must NOT use user-controlled TMPDIR
                self.assertTrue(rec['exe'].startswith('/var/tmp/kubeberth-install.') or rec['exe'].startswith('/tmp/kubeberth-install.'), rec['exe'])
                self.assertFalse(rec['exe'].startswith(str(self.base)), f"used untrusted TMPDIR: {rec['exe']}")
                # Verified temp binary must have been cleaned up by trap after exit
                self.assertFalse(Path(rec['exe']).exists(), f"temp binary leaked: {rec['exe']}")

        # Verify piped `bash -s -- --cn` works and propagates non-zero exit code from install-host
        if handoff_log.exists():
            handoff_log.unlink()
        env_rc = dict(env_root, MOCK_HOST_RC='42')
        res_pipe = subprocess.run(
            ['bash', '-s', '--', '--cn'],
            input=patched_script.read_text(),
            env=env_rc,
            capture_output=True,
            text=True,
            timeout=30,
        )
        self.assertEqual(res_pipe.returncode, 42, res_pipe.stdout + res_pipe.stderr)
        rec_pipe = json.loads(handoff_log.read_text())
        self.assertEqual(rec_pipe['argv'], ['install-host', '--cn'])
        self.assertEqual(rec_pipe['stdin'], '')
        self.assertFalse(Path(rec_pipe['exe']).exists())

        # Verify --binary-only as Linux root stays in legacy binary-only mode
        if self.log.exists():
            self.log.unlink()
        if handoff_log.exists():
            handoff_log.unlink()
        env_bin_only = dict(env_root, KUBEBERTH_INSTALL_DIR=str(self.install))
        res_bo = subprocess.run(['sh', str(patched_script), '--binary-only'], env=env_bin_only, capture_output=True, text=True, timeout=30)
        self.assertEqual(res_bo.returncode, 0, res_bo.stdout + res_bo.stderr)
        self.assertFalse(handoff_log.exists())
        self.assertEqual((self.install / 'kubeberth').read_bytes(), mock_bin)

if __name__=='__main__': unittest.main(argv=[sys.argv[0]],verbosity=2)
