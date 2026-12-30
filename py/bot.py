# -*- coding: utf-8 -*-
"""SOMU MOVIE BOX — Telegram bot (pure Python stdlib, port of lib/tgbot.js).

Talks to MovieBox directly through mbox.MovieBoxClient (same process as the
Python server in py/app.py). Can also run standalone:

    TELEGRAM_BOT_TOKEN=123:abc python3 py/bot.py
"""
import json
import os
import re
import sys
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
import uuid

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

from mbox import (  # noqa: E402
    MovieBoxClient,
    MboxError,
    UA,
    DETAIL_SITE,
    base62_detail_path,
    request_buffer,
)

MAX_PREVIEW_BYTES = 45 * 1024 * 1024
TAB_NAMES = {1: 'होम', 2: 'फ़िल्में', 5: 'टीवी शो', 8: 'एनीमे', 23: 'किड्स'}
MEDIA_HOST_SUFFIXES = ('.aoneroom.com', '.hakunaymatata.com', '.inmoviebox.com')
LOCAL = (os.environ.get('LOCAL_API') or 'http://127.0.0.1:8090').rstrip('/')
WATCHLIST_FILE = os.environ.get('TG_WATCHLIST_FILE') or '/tmp/opencode/tg_watchlist.json'

_TOKEN_CACHE = None
_client_obj = None
_home_cache = {}
_stop = threading.Event()
_status = {
    'running': False,
    'username': None,
    'started_at': None,
    'last_poll_at': None,
    'last_error': None,
}
_status_lock = threading.Lock()

# Old @somuxmusicxbot token that was revoked. Hosts (e.g. Render dashboard) may
# still have it in TELEGRAM_BOT_TOKEN; never let that override the fresh token
# committed in telegram-token.txt.
_DEAD_TOKEN_PREFIXES = ('9074924226:',)


def get_status():
    with _status_lock:
        return dict(_status)


def _set_status(**kw):
    with _status_lock:
        _status.update(kw)


def _token_file():
    root = os.path.dirname(HERE)
    for f in (os.path.join(root, 'telegram-token.txt'), '/tmp/opencode/tg_token.txt'):
        try:
            with open(f, 'r', encoding='utf-8') as fh:
                t = fh.read().strip()
            if t:
                return t
        except Exception:
            pass
    return ''


_REAL_TOKEN_RE = re.compile(r'^\d{8,12}:[A-Za-z0-9_-]{30,40}$')


# ---------------------------------------------------------------- token/config
def get_token():
    global _TOKEN_CACHE
    env_t = (os.environ.get('TELEGRAM_BOT_TOKEN') or '').strip()
    # Fake tokens (e.g. TEST_TOKEN in local e2e harnesses) keep priority.
    if env_t and not env_t.startswith(_DEAD_TOKEN_PREFIXES) and not _REAL_TOKEN_RE.match(env_t):
        return env_t
    if _TOKEN_CACHE and _REAL_TOKEN_RE.match(_TOKEN_CACHE):
        return _TOKEN_CACHE
    t = _token_file()
    if t and _REAL_TOKEN_RE.match(t):
        # A real token committed in telegram-token.txt is the source of truth.
        # This prevents a stale/other bot token left in host env vars (Render
        # dashboard etc.) from overriding the latest token.
        _TOKEN_CACHE = t
        return t
    if env_t and not env_t.startswith(_DEAD_TOKEN_PREFIXES):
        return env_t
    if t:
        _TOKEN_CACHE = t
        return t
    return env_t


def tg_api_base():
    return (os.environ.get('TELEGRAM_API_BASE') or 'https://api.telegram.org').rstrip('/')


def webhook_secret(token):
    import hashlib
    return hashlib.sha256(('somu-webhook:' + str(token)).encode('utf-8')).hexdigest()[:40]


def public_base():
    p = (os.environ.get('PUBLIC_URL') or '').strip()
    if p:
        return p.rstrip('/')
    for name in ('VERCEL_PROJECT_PRODUCTION_URL', 'VERCEL_URL', 'RENDER_EXTERNAL_URL'):
        v = (os.environ.get(name) or '').strip()
        if v:
            if '://' not in v:
                v = 'https://' + v
            return v.rstrip('/')
    best = None
    for f in ('/tmp/opencode/somu-tunnel.log', '/tmp/opencode/tunnel.log'):
        try:
            st = os.stat(f)
            if best is None or st.st_mtime > best[0]:
                with open(f, 'r', encoding='utf-8', errors='replace') as fh:
                    m = re.search(r'https://[a-z0-9-]+\.trycloudflare\.com', fh.read())
                if m:
                    best = (st.st_mtime, m.group(0))
        except Exception:
            pass
    return best[1] if best else LOCAL


def client():
    global _client_obj
    if _client_obj is None:
        _client_obj = MovieBoxClient()
    return _client_obj


def sleep(ms):
    time.sleep(ms / 1000.0)


# ---------------------------------------------------------------- Telegram API
class TgError(Exception):
    def __init__(self, msg, payload=None):
        Exception.__init__(self, msg)
        self.payload = payload or {}


def _tg_http(url, data, content_type, timeout):
    req = urllib.request.Request(url, data=data, method='POST', headers={
        'Content-Type': content_type,
        'Content-Length': str(len(data)),
    })
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
    except urllib.error.HTTPError as e:
        raw = e.read()
    except Exception as e:
        raise TgError('telegram request failed: ' + str(e))
    try:
        return json.loads(raw.decode('utf-8', errors='replace'))
    except Exception:
        return None


def tg_call(method, params=None):
    token = get_token()
    if not token:
        raise TgError('TELEGRAM_BOT_TOKEN missing')
    url = '%s/bot%s/%s' % (tg_api_base(), token, method)
    body = json.dumps(params or {}, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    attempt = 0
    while True:
        j = _tg_http(url, body, 'application/json', 45)
        if not isinstance(j, dict):
            if attempt >= 2:
                raise TgError('telegram %s failed' % method)
            attempt += 1
            sleep(1200 * attempt)
            continue
        if not j.get('ok'):
            if j.get('error_code') == 429:
                retry = (j.get('parameters') or {}).get('retry_after') or 1
                sleep((retry + 1) * 1000)
                continue
            raise TgError(j.get('description') or ('telegram %s failed' % method), j)
        return j.get('result')


def tg_upload(method, fields, file_field, buf, filename='file', mime='application/octet-stream'):
    token = get_token()
    if not token:
        raise TgError('TELEGRAM_BOT_TOKEN missing')
    url = '%s/bot%s/%s' % (tg_api_base(), token, method)
    boundary = '----SomuBoundary' + uuid.uuid4().hex
    parts = []
    for k, v in (fields or {}).items():
        if v is None:
            continue
        if not isinstance(v, str):
            v = json.dumps(v, ensure_ascii=False, separators=(',', ':'))
        parts.append(('--%s\r\nContent-Disposition: form-data; name="%s"\r\n\r\n' % (boundary, k)).encode('utf-8'))
        parts.append(str(v).encode('utf-8'))
        parts.append(b'\r\n')
    parts.append(('--%s\r\nContent-Disposition: form-data; name="%s"; filename="%s"\r\nContent-Type: %s\r\n\r\n' % (
        boundary, file_field, filename, mime or 'application/octet-stream')).encode('utf-8'))
    parts.append(buf)
    parts.append(('\r\n--%s--\r\n' % boundary).encode('utf-8'))
    body = b''.join(parts)
    j = _tg_http(url, body, 'multipart/form-data; boundary=' + boundary, 180)
    if not isinstance(j, dict) or not j.get('ok'):
        raise TgError((j or {}).get('description') if isinstance(j, dict) else ('upload HTTP failed',))
    return j.get('result')


# ---------------------------------------------------------------- watchlist
def _load_watchlist():
    try:
        with open(WATCHLIST_FILE, 'r', encoding='utf-8') as fh:
            db = json.load(fh)
        return db if isinstance(db, dict) else {}
    except Exception:
        return {}


def _save_watchlist(db):
    try:
        d = os.path.dirname(WATCHLIST_FILE)
        if d and not os.path.isdir(d):
            os.makedirs(d, exist_ok=True)
        with open(WATCHLIST_FILE + '.tmp', 'w', encoding='utf-8') as fh:
            json.dump(db, fh)
        os.replace(WATCHLIST_FILE + '.tmp', WATCHLIST_FILE)
    except Exception:
        pass


def watchlist_of(chat_id):
    db = _load_watchlist()
    v = db.get(str(chat_id))
    return v if isinstance(v, list) else []


def add_watchlist(chat_id, item):
    db = _load_watchlist()
    key = str(chat_id)
    lst = db.get(key) if isinstance(db.get(key), list) else []
    if not any(str(x.get('id')) == str(item.get('id')) for x in lst if isinstance(x, dict)):
        lst.append(item)
    db[key] = lst[-50:]
    _save_watchlist(db)


# ---------------------------------------------------------------- MovieBox data
def pick_subject(raw):
    if not isinstance(raw, dict):
        return None
    s = raw
    if isinstance(s.get('subject'), dict):
        s = s['subject']
    if not (s.get('subjectId') or s.get('id')):
        return None
    return s


def search_items(q):
    d = client().search(q, 1, 8)
    data = (d or {}).get('data') or {}
    items = data.get('items') or data.get('subjects') or []
    out = []
    for it in items:
        s = pick_subject(it)
        if s:
            out.append(s)
    return out


def get_detail(subject_id):
    d = (client().detail(subject_id) or {}).get('data') or {}
    seasons = []
    try:
        s = client().season_info(subject_id)
        seasons = ((s or {}).get('data') or {}).get('seasons') or []
    except Exception:
        seasons = []
    return d, seasons


def home_rows(tab_id):
    hit = _home_cache.get(tab_id)
    if hit and time.time() - hit[0] < 5 * 60:
        return hit[1]
    d = client().home_tab(tab_id, 1)
    items = ((d or {}).get('data') or {}).get('items') or []
    _home_cache[tab_id] = (time.time(), items)
    return items


def play_info(subject_id, se, ep):
    dp = base62_detail_path(subject_id)
    raw = client().web_play(subject_id, se, ep, dp)
    streams = ((raw or {}).get('data') or {}).get('streams') or []
    return streams, (DETAIL_SITE + '/detail/' + dp)


def _media_allowed(url):
    try:
        host = (urllib.parse.urlsplit(url).hostname or '').lower()
    except Exception:
        return False
    if not host:
        return False
    for s in MEDIA_HOST_SUFFIXES:
        bare = s.lstrip('.')
        if host == bare or host.endswith(s):
            return True
    return False


# ---------------------------------------------------------------- formatting
def esc_html(s):
    return str('' if s is None else s).replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;')


def fmt_size(n):
    try:
        n = float(n)
    except Exception:
        return ''
    if n != n or n <= 0:
        return ''
    if n >= 1024 ** 3:
        return '%.2f GB' % (n / 1024 ** 3)
    if n >= 1024 ** 2:
        return '%.0f MB' % (n / 1024 ** 2)
    return '%.0f KB' % (n / 1024)


# ---------------------------------------------------------------- keyboards
def subject_buttons(raw_list, limit=12):
    rows = []
    for raw in (raw_list or []):
        s = pick_subject(raw)
        if not s:
            continue
        sid = s.get('subjectId') or s.get('id')
        title = str(s.get('title') or 'बिना शीर्षक')
        year = str(s.get('releaseDate') or '')[:4]
        icon = '📺' if int(s.get('subjectType') or 0) == 2 else '🎬'
        label = ('%s %s%s' % (icon, title, (' (%s)' % year) if year else ''))[:60]
        rows.append([{'text': label, 'callback_data': 'd:%s' % sid}])
        if len(rows) >= limit:
            break
    return rows


def main_menu_keyboard():
    base = public_base()
    return {'inline_keyboard': [
        [{'text': '🔍 खोजें', 'callback_data': 'm:search'}, {'text': '🔥 ट्रेंडिंग', 'callback_data': 'm:trending'}],
        [{'text': '🎬 फ़िल्में', 'callback_data': 't:2'}, {'text': '📺 टीवी शो', 'callback_data': 't:5'}],
        [{'text': '⭐ एनीमे', 'callback_data': 't:8'}, {'text': '🧒 किड्स', 'callback_data': 't:23'}],
        [{'text': '🗂 कैटेगरी', 'callback_data': 'm:cats'}, {'text': '👁 वॉचलिस्ट', 'callback_data': 'm:watchlist'}],
        [{'text': '🌐 वेब ऐप में देखें', 'web_app': {'url': base + '/#/home/1'}}],
    ]}


def welcome_text():
    return (
        '🎬 <b>SOMU MOVIE BOX</b>\n<i>WATCH • STREAM • ENJOY</i>\n\n'
        '✅ <b>स्वागत है!</b>\n\n'
        '🔍 <b>स्मार्ट खोज</b> — नाम लिखें, सीधा मिल जाएगा\n'
        '📥 <b>HD डाउनलोड</b> — 480p · 720p · 1080p लिंक\n'
        '▶️ <b>ऑनलाइन देखें</b> — बिना डाउनलोड, सीधा स्ट्रीम\n'
        '🎞 <b>मल्टी ऑडियो</b> — हिंदी · English · तमिल · तेलुगु\n'
        '🔥 <b>ट्रेंडिंग</b> · 🗂 <b>कैटेगरी</b> · 👁 <b>वॉचलिस्ट</b>\n\n'
        '<b>तेज़ • फ्री • 24×7</b>\n👇 नीचे बटन से शुरू करें'
    )


def help_text():
    return (
        '🎬 <b>SOMU MOVIE BOX</b>\n\n'
        'मूवी/सीरीज़ का नाम लिखें → परिणाम → टाइटल पर टैप → विवरण + प्ले।\n\n'
        'कमांड: /start · /menu · /trending · /search <i>नाम</i> · /help\n'
        'वेब ऐप: नीचे मेन्यू का <b>🌐 वेब ऐप में देखें</b> बटन।'
    )


def edit_or_send(chat_id, msg_id, text, keyboard=None):
    if msg_id:
        try:
            params = {'chat_id': chat_id, 'message_id': msg_id, 'text': text, 'parse_mode': 'HTML'}
            if keyboard is not None:
                params['reply_markup'] = keyboard
            tg_call('editMessageText', params)
            return
        except Exception:
            pass
    params = {'chat_id': chat_id, 'text': text, 'parse_mode': 'HTML'}
    if keyboard is not None:
        params['reply_markup'] = keyboard
    tg_call('sendMessage', params)


def _send(chat_id, text, keyboard=None):
    params = {'chat_id': chat_id, 'text': text, 'parse_mode': 'HTML'}
    if keyboard is not None:
        params['reply_markup'] = keyboard
    return tg_call('sendMessage', params)


def _typing(chat_id, action='typing'):
    try:
        tg_call('sendChatAction', {'chat_id': chat_id, 'action': action})
    except Exception:
        pass


# ---------------------------------------------------------------- menus
def show_menu(chat_id, msg_id=None):
    edit_or_send(chat_id, msg_id, welcome_text(), main_menu_keyboard())


def show_cats(chat_id, msg_id=None):
    edit_or_send(chat_id, msg_id, '🗂 <b>कैटेगरी</b> — क्या देखना है?', {'inline_keyboard': [
        [{'text': '🎬 फ़िल्में', 'callback_data': 't:2'}, {'text': '📺 टीवी शो', 'callback_data': 't:5'}],
        [{'text': '⭐ एनीमे', 'callback_data': 't:8'}, {'text': '🧒 किड्स', 'callback_data': 't:23'}],
        [{'text': '🔥 ट्रेंडिंग', 'callback_data': 'm:trending'}],
        [{'text': '🏠 मेन्यू', 'callback_data': 'm:menu'}],
    ]})


def show_tab(chat_id, msg_id, tab_id):
    try:
        items = home_rows(tab_id)
        rows = []
        for i, it in enumerate(items):
            if isinstance(it, dict) and (it.get('subjects') or []):
                label = ('📂 ' + str(it.get('title') or 'सूची').strip())[:60]
                rows.append([{'text': label, 'callback_data': 'r:%s:%s' % (tab_id, i)}])
        rows = rows[:11]
        rows.append([{'text': '🔙 कैटेगरी', 'callback_data': 'm:cats'}, {'text': '🏠 मेन्यू', 'callback_data': 'm:menu'}])
        label = TAB_NAMES.get(tab_id, 'टैब %s' % tab_id)
        edit_or_send(chat_id, msg_id, '🗂 <b>%s</b> — कैटेगरी चुनें:' % esc_html(label), {'inline_keyboard': rows})
    except Exception as e:
        edit_or_send(chat_id, msg_id, '❌ कैटेगरी लोड नहीं हो सकीं: ' + esc_html(e), {
            'inline_keyboard': [[{'text': '🏠 मेन्यू', 'callback_data': 'm:menu'}]],
        })


def show_row(chat_id, msg_id, tab_id, idx):
    try:
        items = home_rows(tab_id)
        row = items[idx] if 0 <= idx < len(items) else None
        if not row or not (row.get('subjects') or []):
            edit_or_send(chat_id, msg_id, '😕 इस कैटेगरी में कुछ नहीं मिला।', {'inline_keyboard': [[
                {'text': '🔙 वापस', 'callback_data': 't:%s' % tab_id},
                {'text': '🏠 मेन्यू', 'callback_data': 'm:menu'},
            ]]})
            return
        rows = subject_buttons(row.get('subjects'), 12)
        rows.append([{'text': '🔙 वापस', 'callback_data': 't:%s' % tab_id}, {'text': '🏠 मेन्यू', 'callback_data': 'm:menu'}])
        edit_or_send(chat_id, msg_id, '📂 <b>%s</b>\nविवरण + प्ले के लिए टैप करें:' % esc_html(str(row.get('title') or '').strip()),
                     {'inline_keyboard': rows})
    except Exception as e:
        edit_or_send(chat_id, msg_id, '❌ लोड नहीं हो सका: ' + esc_html(e), {
            'inline_keyboard': [[{'text': '🏠 मेन्यू', 'callback_data': 'm:menu'}]],
        })


def show_trending(chat_id, msg_id=None):
    try:
        items = home_rows(1)
        with_subs = [it for it in items if isinstance(it, dict) and (it.get('subjects') or [])]
        row = None
        for it in with_subs:
            if re.search(r'trending', str(it.get('title') or ''), re.I):
                row = it
                break
        if row is None and with_subs:
            row = with_subs[0]
        subs = row.get('subjects') if row else []
        rows = subject_buttons(subs, 12)
        rows.append([{'text': '🔍 नई खोज', 'callback_data': 'm:search'}, {'text': '🏠 मेन्यू', 'callback_data': 'm:menu'}])
        edit_or_send(chat_id, msg_id, '🔥 <b>%s</b>' % esc_html(str((row or {}).get('title') or 'ट्रेंडिंग').strip()),
                     {'inline_keyboard': rows})
    except Exception as e:
        edit_or_send(chat_id, msg_id, '❌ ट्रेंडिंग लोड नहीं हो सकी: ' + esc_html(e), {
            'inline_keyboard': [[{'text': '🏠 मेन्यू', 'callback_data': 'm:menu'}]],
        })


def show_watchlist(chat_id, msg_id=None):
    lst = watchlist_of(chat_id)
    if not lst:
        edit_or_send(chat_id, msg_id,
                     '👁 <b>वॉचलिस्ट</b>\n\nअभी खाली है — किसी टाइटल का विवरण खोलें और ➕ वॉचलिस्ट दबाएँ।',
                     {'inline_keyboard': [[{'text': '🏠 मेन्यू', 'callback_data': 'm:menu'}]]})
        return
    rows = []
    for x in lst:
        label = ('🎬 ' + str(x.get('title') or x.get('id')))[:60]
        rows.append([{'text': label, 'callback_data': 'd:%s' % x.get('id')}])
    rows.append([{'text': '🏠 मेन्यू', 'callback_data': 'm:menu'}])
    edit_or_send(chat_id, msg_id, '👁 <b>वॉचलिस्ट</b> — खोलने के लिए टैप करें:', {'inline_keyboard': rows})


# ---------------------------------------------------------------- flows
def on_search(chat_id, q):
    _typing(chat_id)
    try:
        items = search_items(q)
    except Exception as e:
        _send(chat_id, '❌ खोज विफल: ' + esc_html(e))
        return
    if not items:
        _send(chat_id, '😕 "<b>%s</b>" के लिए कुछ नहीं मिला।\nदूसरा नाम आज़माएँ या /start दबाएँ।' % esc_html(q))
        return
    rows = subject_buttons(items, 8)
    rows.append([{'text': '🔍 नई खोज', 'callback_data': 'm:search'}, {'text': '🏠 मेन्यू', 'callback_data': 'm:menu'}])
    _send(chat_id, '🔍 <b>%s</b> — परिणाम:\nकिसी टाइटल पर टैप करें (विवरण + प्ले)।' % esc_html(q),
          {'inline_keyboard': rows})


TRAILER_PROMO_MARKERS = ('80da52722ee7de7a4303290af6783424',)


def is_promo_video(url, size=None, duration=None):
    """MovieBox replaced most trailers with a 23s \"app update\" notice clip."""
    u = str(url or '')
    if any(m in u for m in TRAILER_PROMO_MARKERS):
        return True
    try:
        sz = int(size or 0)
    except Exception:
        sz = 0
    try:
        du = float(duration or 0)
    except Exception:
        du = 0
    if sz == 824720 and (du <= 0 or du <= 35):
        return True
    return False


def genuine_trailer(d):
    """Return a real trailer URL, or None if it is the upgrade notice clip."""
    trailer = (d or {}).get('trailer') or {}
    v = trailer.get('VideoAddress') if isinstance(trailer, dict) else None
    meta = v if isinstance(v, dict) else {}
    url = (v or {}).get('url') if isinstance(v, dict) else None
    if not url:
        pre = (d or {}).get('preVideoAddress')
        if isinstance(pre, list) and pre and isinstance(pre[0], dict):
            url = pre[0].get('url')
            meta = pre[0]
    if not url:
        return None
    if is_promo_video(url, meta.get('size'), meta.get('duration')):
        return None
    return url


def on_detail(chat_id, subject_id):
    try:
        d, seasons = get_detail(subject_id)
    except Exception as e:
        _send(chat_id, '❌ विवरण लोड नहीं हो सका: ' + esc_html(e))
        return

    usable = [s for s in (seasons or []) if isinstance(s, dict) and int(s.get('maxEp') or 0) > 0]
    is_series = int(d.get('subjectType') or 0) == 2 or len(usable) > 0
    se, ep = 0, 0
    if is_series and usable:
        se = usable[0].get('se')
        se = 1 if se is None else se
        ep = 1

    year = str(d.get('releaseDate') or '')[:4]
    metas = ' · '.join([x for x in [
        ('⭐ %s' % d.get('imdbRatingValue')) if d.get('imdbRatingValue') else '',
        year,
        str(d.get('duration') or ''),
        str(d.get('contentRating') or ''),
    ] if x])
    desc = re.sub(r'\s+', ' ', str(d.get('description') or '')).strip()[:330]
    lines = ['<b>%s</b>' % esc_html(d.get('title') or 'बिना शीर्षक')]
    if metas:
        lines.append(metas)
    if d.get('genre'):
        lines.append('🏷 ' + esc_html(d.get('genre')))
    lines.append(('📺 टीवी सीरीज़' + (' · %d सीज़न' % len(usable) if usable else '')) if is_series else '🎬 फ़िल्म')
    if desc:
        lines.append('')
        lines.append(esc_html(desc))
    caption = '\n'.join(lines)[:1024]

    watch_url = '%s/#/watch/%s?se=%s&ep=%s' % (public_base(), urllib.parse.quote(str(subject_id), safe=''), se, ep)
    trailer_url = genuine_trailer(d)
    rows = []
    if trailer_url:
        rows.append([{'text': '🎬 प्रीव्यू', 'callback_data': 'p:%s' % subject_id}])
    rows.append([{'text': '▶️ ऑनलाइन देखें', 'web_app': {'url': watch_url}}])
    rows.append([{'text': '📥 डाउनलोड / क्वालिटी', 'callback_data': 'dl:%s' % subject_id},
                 {'text': '➕ वॉचलिस्ट', 'callback_data': 'wl:%s' % subject_id}])
    rows.append([{'text': '🔍 नई खोज', 'callback_data': 'm:search'}, {'text': '🏠 मेन्यू', 'callback_data': 'm:menu'}])
    markup = {'inline_keyboard': rows}

    cover = d.get('cover')
    if isinstance(cover, dict):
        cover = cover.get('url')
    sent = False
    if cover:
        try:
            r = request_buffer(cover, method='GET', headers={
                'User-Agent': UA,
                'Referer': DETAIL_SITE + '/',
                'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
                'Accept-Encoding': 'identity',
            }, timeout=60, max_redirects=2)
            ctype = str(r.headers.get('content-type') or '').lower()
            if r.status == 200 and (ctype.startswith('image/') or ctype in ('', 'application/octet-stream')):
                tg_upload('sendPhoto', {
                    'chat_id': chat_id,
                    'caption': caption,
                    'parse_mode': 'HTML',
                    'reply_markup': markup,
                }, 'photo', r.body, 'cover.jpg', 'image/jpeg')
                sent = True
        except Exception as e:
            sys.stderr.write('[bot] photo failed: %s\n' % e)
    if not sent:
        _send(chat_id, caption, markup)


def on_preview(chat_id, subject_id):
    _typing(chat_id, 'upload_video')
    try:
        d = (client().detail(subject_id) or {}).get('data') or {}
    except Exception as e:
        _send(chat_id, '❌ प्रीव्यू विफल: ' + esc_html(e))
        return
    url = genuine_trailer(d)
    if not url:
        _send(chat_id, 'इस टाइटल का ऑफ़िशियल प्रीव्यू उपलब्ध नहीं है।')
        return
    if not _media_allowed(url):
        _send(chat_id, 'प्रीव्यू URL अनुमत होस्ट का नहीं है।')
        return
    try:
        r = request_buffer(url, method='GET', headers={
            'User-Agent': UA,
            'Referer': DETAIL_SITE + '/',
            'Accept': '*/*',
            'Accept-Encoding': 'identity',
        }, timeout=120, max_redirects=2)
        if r.status != 200:
            raise MboxError('stream HTTP %d' % r.status)
        buf = r.body
        if len(buf) > MAX_PREVIEW_BYTES:
            raise MboxError('preview too large for Telegram')
        tg_upload('sendVideo', {
            'chat_id': chat_id,
            'caption': ('▶️ ' + esc_html(d.get('title') or ''))[:1024],
            'parse_mode': 'HTML',
            'supports_streaming': 'true',
        }, 'video', buf, 'preview.mp4', 'video/mp4')
    except Exception as e:
        _send(chat_id, '❌ प्रीव्यू भेजने में दिक्कत: ' + esc_html(e))


def on_download(chat_id, subject_id):
    _typing(chat_id)
    try:
        d, seasons = get_detail(subject_id)
        usable = [s for s in (seasons or []) if isinstance(s, dict) and int(s.get('maxEp') or 0) > 0]
        is_series = int(d.get('subjectType') or 0) == 2 or len(usable) > 0
        se, ep = 0, 0
        if is_series and usable:
            se = usable[0].get('se')
            se = 1 if se is None else se
            ep = 1
        streams, referer = play_info(subject_id, se, ep)
        if not streams:
            _send(chat_id, '❌ इस एपिसोड के लिए कोई स्ट्रीम नहीं मिली।')
            return
        base = public_base()
        rows = []
        for s in streams:
            res = str(s.get('resolutions') or '').split(',')[0].strip()
            label = ('%sp %s%s' % (
                res if res else 'Auto',
                s.get('codecName') or s.get('format') or '',
                (' · ' + fmt_size(s.get('size'))) if s.get('size') else '',
            )).strip()
            url = '%s/api/stream?url=%s&ref=%s' % (
                base, urllib.parse.quote(str(s.get('url') or ''), safe=''),
                urllib.parse.quote(referer, safe=''))
            rows.append([{'text': ('📥 ' + label)[:60], 'url': url}])
        rows.append([{'text': '🏠 मेन्यू', 'callback_data': 'm:menu'}])
        title = str(d.get('title') or 'टाइटल') + ((' · S%s E%s' % (se, ep)) if (is_series and usable) else '')
        _send(chat_id, '📥 <b>%s</b>\nक्वालिटी लिंक (टैप करके स्ट्रीम/डाउनलोड करें):' % esc_html(title),
              {'inline_keyboard': rows})
    except Exception as e:
        _send(chat_id, '❌ डाउनलोड लिंक लोड नहीं हो सके: ' + esc_html(e))


def on_watchlist_add(chat_id, subject_id):
    try:
        d = (client().detail(subject_id) or {}).get('data') or {}
        add_watchlist(chat_id, {'id': str(subject_id), 'title': d.get('title') or ('#' + str(subject_id))})
    except Exception:
        add_watchlist(chat_id, {'id': str(subject_id), 'title': '#' + str(subject_id)})


# ---------------------------------------------------------------- updates
def handle_update(upd):
    if not isinstance(upd, dict):
        return
    if upd.get('message'):
        m = upd['message']
        chat_id = (m.get('chat') or {}).get('id')
        text = (m.get('text') or '').strip()
        if not chat_id or not text:
            return
        if text in ('/start', '/menu'):
            return show_menu(chat_id, None)
        if text == '/help':
            return _send(chat_id, help_text())
        if text == '/trending':
            return show_trending(chat_id, None)
        if text.startswith('/search'):
            q = text[7:].strip()
            if not q:
                return _send(chat_id, '🔍 मूवी या सीरीज़ का नाम लिखें — जैसे /search Avatar')
            return on_search(chat_id, q)
        return on_search(chat_id, text[:120])

    if upd.get('callback_query'):
        cq = upd['callback_query']
        msg = cq.get('message') or {}
        chat_id = (msg.get('chat') or {}).get('id')
        msg_id = msg.get('message_id')
        data = cq.get('data') or ''
        parts = data.split(':')
        act = parts[0] if parts else ''
        toast_text = ''
        if act == 'wl' and len(parts) > 1:
            try:
                on_watchlist_add(chat_id, parts[1])
            except Exception:
                pass
            toast_text = '✅ वॉचलिस्ट में जुड़ गया'
        try:
            tg_call('answerCallbackQuery', {'callback_query_id': cq.get('id'), 'text': toast_text})
        except Exception:
            pass
        if not chat_id:
            return
        if act == 'm':
            sub = parts[1] if len(parts) > 1 else ''
            if sub == 'menu':
                return show_menu(chat_id, msg_id)
            if sub == 'search':
                return _send(chat_id, '🔍 मूवी या सीरीज़ का नाम लिखें…')
            if sub == 'trending':
                return show_trending(chat_id, msg_id)
            if sub == 'cats':
                return show_cats(chat_id, msg_id)
            if sub == 'watchlist':
                return show_watchlist(chat_id, msg_id)
            return
        if act == 't' and len(parts) > 1:
            return show_tab(chat_id, msg_id, int(parts[1]))
        if act == 'r' and len(parts) > 2:
            return show_row(chat_id, msg_id, int(parts[1]), int(parts[2]))
        if act == 'd' and len(parts) > 1:
            return on_detail(chat_id, parts[1])
        if act == 'p' and len(parts) > 1:
            return on_preview(chat_id, parts[1])
        if act == 'dl' and len(parts) > 1:
            return on_download(chat_id, parts[1])


# ---------------------------------------------------------------- polling loop
def poll_forever(log=print):
    if not get_token():
        raise RuntimeError('TELEGRAM_BOT_TOKEN missing')
    _set_status(running=False, started_at=time.time(), last_error=None)
    try:
        # Polling mode needs no webhook; clear any leftover webhook so Telegram
        # does not reject getUpdates with 409 Conflict.
        tg_call('deleteWebhook', {'drop_pending_updates': False})
    except Exception:
        pass
    me = tg_call('getMe')
    username = (me or {}).get('username')
    _set_status(running=True, username=username, last_error=None)
    log('[bot] @%s ready (public %s)' % (username, public_base()))
    try:
        tg_call('setMyCommands', {'commands': [
            {'command': 'start', 'description': 'शुरू करें / मुख्य मेन्यू'},
            {'command': 'search', 'description': 'फ़िल्में और सीरीज़ खोजें'},
            {'command': 'trending', 'description': 'अभी ट्रेंडिंग'},
            {'command': 'menu', 'description': 'मुख्य मेन्यू'},
            {'command': 'help', 'description': 'मदद'},
        ]})
    except Exception:
        pass
    offset = 0
    while not _stop.is_set():
        try:
            updates = tg_call('getUpdates', {
                'offset': offset,
                'timeout': 25,
                'allowed_updates': ['message', 'callback_query'],
            })
            _set_status(last_poll_at=time.time(), last_error=None, running=True)
            for u in updates or []:
                if isinstance(u, dict):
                    offset = int(u.get('update_id') or 0) + 1
                    try:
                        handle_update(u)
                    except Exception as e:
                        log('[bot] update error: %s' % e)
        except Exception as e:
            _set_status(last_error=str(e))
            log('[bot] poll error: %s' % e)
            if _stop.wait(3):
                break


def start_background(log=print):
    t = threading.Thread(target=_run_safe, args=(log,), daemon=True, name='tg-bot')
    t.start()
    return t


def _run_safe(log):
    try:
        poll_forever(log)
    except Exception as e:
        _set_status(running=False, last_error=str(e))
        log('[bot] fatal: %s' % e)


def stop():
    _stop.set()
    _set_status(running=False)


def main():
    token = get_token()
    if not token:
        sys.stderr.write('TELEGRAM_BOT_TOKEN missing (env, ./telegram-token.txt or /tmp/opencode/tg_token.txt)\n')
        sys.exit(1)
    try:
        poll_forever()
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
