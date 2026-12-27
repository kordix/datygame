// One session per tab. Serialize requests so a late reply cannot undo a move.
function multiplayer(vm) {
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)),
        n => n.toString(16).padStart(2, '0')).join('');
    let active = true, busy = false, pending = false, joining = true;
    let match = null, pc, channel, timer, deadline;
    let signals = [];

    function closePeer() {
        clearTimeout(deadline);
        const old = pc;
        pc = channel = null;
        signals = [];
        old?.close();
    }

    function connected() {
        return channel?.readyState === 'open';
    }

    function schedule(delay) {
        clearTimeout(timer);
        if (active) timer = setTimeout(() => sync(), delay);
    }

    function fallback() {
        closePeer();
        schedule(0);
    }

    function bind(dc) {
        channel = dc;
        dc.onopen = () => {
            if (channel !== dc) return;
            clearTimeout(deadline);
            sync();
        };
        dc.onmessage = () => { if (channel === dc) sync(); };
        dc.onclose = () => { if (channel === dc) fallback(); };
    }

    async function negotiate(messages, start) {
        if (start && window.RTCPeerConnection) {
            const current = pc = new RTCPeerConnection({
                iceServers: [{urls: 'stun:stun.l.google.com:19302'}]
            });
            deadline = setTimeout(fallback, 5000);
            current.onicecandidate = ({candidate}) => {
                if (candidate && pc === current && !connected()) {
                    signals.push({ice: candidate.toJSON()});
                    schedule(0);
                }
            };
            current.onconnectionstatechange = () => {
                if (pc === current && ['failed', 'disconnected'].includes(current.connectionState)) fallback();
            };
            current.ondatachannel = e => { if (pc === current) bind(e.channel); };
            if (vm.side === 0) {
                bind(current.createDataChannel('daty'));
                await current.setLocalDescription(await current.createOffer());
                signals.unshift({description: current.localDescription.toJSON()});
            }
        }
        for (const {description, ice} of messages) {
            if (!pc || connected()) break;
            if (description) {
                await pc.setRemoteDescription(description);
                if (description.type === 'offer') {
                    await pc.setLocalDescription(await pc.createAnswer());
                    signals.unshift({description: pc.localDescription.toJSON()});
                }
            } else if (ice) await pc.addIceCandidate(ice);
        }
    }

    async function request(extra) {
        const response = await fetch('game.php', {
            method: 'POST', keepalive: !!extra.leave,
            headers: {'Content-Type': 'application/json', 'X-Daty': 'game'},
            signal: AbortSignal.timeout?.(6000),
            body: JSON.stringify({id, match, version: vm.board?.version, ...extra})
        });
        if (response.status === 503) {
            const data = await response.json().catch(() => null);
            const messages = {
                directory: 'PHP nie może utworzyć prywatnego katalogu sesji',
                open: 'PHP nie może otworzyć multiplayer.json do zapisu',
                lock: 'PHP nie może zablokować pliku sesji',
                read: 'PHP nie może odczytać pliku sesji',
                write: 'PHP nie może zapisać pliku sesji'
            };
            const reason = messages[data?.storageError] || 'Serwer niedostępny, brak szczegółów z game.php';
            throw new Error('HTTP 503 · ' + reason);
        }
        return response;
    }

    async function sync(index) {
        if (!active) return;
        if (busy) {
            // A click can coincide with a presence check.
            if (index !== undefined) queuedMove = {index, match, version: vm.board.version};
            pending = true;
            return;
        }
        busy = true;
        clearTimeout(timer);
        let delay = 1000;
        try {
            const response = await request({join: joining, index, signals: signals.splice(0)});
            if (!active) return;
            if (response.status === 410) {
                vm.solo('Sesja zakończona. Możesz rozpocząć nową grę.');
                return;
            }
            if (response.status === 409) {
                vm.status = 'Gra zajęta (2/2). Czekam na wolne miejsce…';
                vm.board = null;
                vm.ready = false;
                closePeer();
                match = null;
                return;
            }
            if (!response.ok) throw new Error('Błąd serwera HTTP ' + response.status);
            const data = await response.json();
            if (!active) return;
            joining = false;
            if (!data.match) {
                closePeer();
                match = vm.board = null;
                vm.ready = false;
                vm.status = 'Połączeni: 1/2 · Czekam na drugiego gracza…';
                return;
            }
            const start = match !== data.match;
            if (start) closePeer();
            match = data.match;
            vm.side = data.side;
            if (data.board) vm.board = data.board;
            try {
                await negotiate(data.signals, start);
                if (connected() && index !== undefined) channel.send('load');
            } catch {
                closePeer();
            }
            if (!active) return;
            vm.ready = true;
            vm.status = 'Połączeni: 2/2 · ' + (connected() ? '🟢 WebRTC' : pc ? 'Łączenie…' : '🟡 HTTP');
            // Keep the seat alive even when nobody plays for a while.
            delay = connected() ? 15000 : pc ? 350 : 1000;
        } catch (error) {
            if (!active) return;
            vm.ready = false;
            const reason = error instanceof SyntaxError ? 'Nieprawidłowa odpowiedź game.php' :
                error instanceof TypeError || error.name === 'TimeoutError' ? 'Offline' : error.message;
            vm.status = '🔴 ' + reason + ' · Ponawiam połączenie…';
            closePeer();
        } finally {
            busy = false;
            if (active) {
                const move = queuedMove;
                queuedMove = null;
                vm.saving = false;
                if (move && vm.canPlay && move.match === match && move.version === vm.board.version) {
                    vm.saving = true;
                    sync(move.index);
                } else {
                    schedule(pending || signals.length ? 0 : delay);
                }
                pending = false;
            }
        }
    }

    let queuedMove = null;
    sync();
    return {
        move: sync,
        stop(reset = false) {
            active = false;
            clearTimeout(timer);
            closePeer();
            if (reset) return request({reset: true});
            request({leave: true}).catch(() => {});
        }
    };
}

let session;
Vue.createApp({
    data: () => ({
        notice: '', board: null, multi: false, ready: false, saving: false, resetting: false, side: 0, status: ''
    }),
    computed: {
        score() {
            return this.board && [...this.board.skuchy, this.board.endgame];
        },
        result() {
            if (!this.board?.activedata) return 'Wszystkie daty ułożone!';
            return this.board.activegracz === this.side ? 'Masz 6 skuch. Przegrywasz.' : 'Rywal ma 6 skuch. Wygrywasz!';
        },
        canPlay() {
            return this.ready && !this.saving && this.board && !this.board.endgame &&
                this.board.activegracz === this.side;
        }
    },
    watch: {
        score(next, prev) {
            const popup = this.$refs.popup;
            if (!next) return popup.close();
            const p = this.board.skuchy.findIndex((n,i) => prev && n > prev[i]);
            if (p >= 0 || (this.board.endgame && !prev?.[prev.length-1])) {
                this.notice = (p === this.side ? 'Spróbuj w innym miejscu.' : 'Rywal pomylił się.') +
                    ' Skuchy: ' + next[p] + '/6';
                if (!popup.open) popup.showModal();
            }
        }
    },
    mounted() {
        this.solo();
        window.addEventListener('pagehide', () => session?.stop());
        window.addEventListener('pageshow', event => {
            if (event.persisted && this.multi) this.join();
        });
    },
    methods: {
        picture({art}) {
            if (art == null) return {};
            return {
                backgroundImage: 'url(deck' + Math.floor(art/16) + '.jpg)',
                backgroundPosition: (art%4 * 100/3) + '% ' + (Math.floor(art/4)%4 * 100/3) + '%'
            };
        },
        join() {
            this.multi = true;
            this.ready = this.saving = false;
            this.board = null;
            this.status = 'Szukam gracza…';
            session = multiplayer(this);
        },
        async resetSession() {
            if (!confirm('Wyczyścić sesję multiplayer? Obaj gracze stracą postęp w tej rozgrywce.')) return;
            this.resetting = true;
            this.ready = false;
            this.status = 'Czyszczenie sesji…';
            try {
                const response = await session.stop(true);
                if (response.status === 409) {
                    this.status = 'Tylko uczestnik trwającej gry może ją wyczyścić.';
                    return;
                }
                if (!response.ok || !(await response.json()).reset) throw new Error();
                session = null;
                await this.solo('Sesja wyczyszczona. Możesz rozpocząć nową grę.');
            } catch (error) {
                this.status = 'Nie potwierdzono resetu. ' + error.message;
            } finally {
                this.resetting = false;
            }
        },
        async solo(message) {
            session?.stop();
            session = null;
            this.multi = this.ready = this.saving = false;
            this.side = 0;
            this.board = null;
            this.status = typeof message === 'string' ? message : 'Gra solo';
            try {
                const [deck, datystol] = await Promise.all(['cards.json', 'bounds.json']
                    .map(async path => (await fetch(path)).json()));
                if (this.multi) return;
                this.board = {deck, datystol, activegracz: 0, skuchy: [0], endgame: false};
                this.draw();
                this.ready = true;
            } catch {
                if (!this.multi) this.status = 'Nie udało się wczytać kart.';
            }
        },
        draw() {
            const deck = this.board.deck;
            this.board.activedata = deck.splice(Math.floor(Math.random() * deck.length), 1)[0];
            this.board.endgame = !this.board.activedata;
        },
        layCard(index) {
            if (!this.canPlay) return;
            if (this.multi) {
                this.saving = true;
                session.move(index);
                return;
            }
            const {datystol, activedata, skuchy} = this.board;
            if (datystol[index].rok < activedata.rok && activedata.rok < datystol[index+1].rok) {
                datystol.splice(index+1, 0, activedata);
                this.draw();
                // Preserve the original solo save format, separate from multiplayer.
                const {deck, ...state} = this.board;
                fetch('api/save.php', {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify({...state, daty: deck, gracze: [{color: 'red'}], activeindex: 0})
                }).then(response => {
                    if (!response.ok) throw new Error(response.status);
                }).catch(() => {
                    if (!this.multi) this.status = 'Gra solo · Nie udało się zapisać gry';
                });
            } else {
                this.board.endgame = ++skuchy[0] > 5;
            }
        }
    }
}).mount('#app');
