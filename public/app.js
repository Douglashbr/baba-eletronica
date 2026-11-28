"use strict";

/* ============================================================
   Babá Eletrônica — WebRTC ponto a ponto, só na rede local.

   Como a restrição "mesma rede" funciona:
   1. Sem servidores STUN/TURN: os celulares só conhecem os próprios
      endereços locais, então não conseguem se achar pela internet.
   2. Os dados de conexão (SDP) são filtrados nos dois lados: só passam
      endereços de rede privada (192.168.x, 10.x, 172.16-31.x, .local…).
      Isso bloqueia até IPv6 público, que poderia atravessar a internet.
   3. Depois de conectar, cada lado confere qual rota foi usada e
      derruba a conexão se não for de rede local.
   ============================================================ */

const $ = (s) => document.querySelector(s);
const API = "/api/sinal";
const RTC_CONFIG = { iceServers: [] };
const espera = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- rede local ----------
function enderecoLocal(addr) {
  if (!addr) return false;
  addr = String(addr).toLowerCase().replace(/^\[|\]$/g, "");
  if (addr.endsWith(".local")) return true; // mDNS: só resolve dentro da rede
  const v4 = addr.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const a = +v4[1], b = +v4[2];
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  if (addr.includes(":")) {
    // fe80::/10 (link-local) e fc00::/7 (ULA). IPv6 global fica de fora.
    return /^fe[89ab]/.test(addr) || /^f[cd]/.test(addr);
  }
  return false;
}

function filtrarSDP(sdp) {
  return sdp
    .split("\r\n")
    .filter((l) => !l.startsWith("a=candidate:") || enderecoLocal(l.split(" ")[4]))
    .join("\r\n");
}

const temCandidatos = (sdp) => /\r\na=candidate:/.test(sdp);

function aguardarICE(pc, ms = 4000) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === "complete") return resolve();
    const t = setTimeout(resolve, ms);
    pc.addEventListener("icegatheringstatechange", () => {
      if (pc.iceGatheringState === "complete") { clearTimeout(t); resolve(); }
    });
  });
}

async function rotaEhLocal(pc) {
  try {
    const stats = await pc.getStats();
    let par = null;
    stats.forEach((s) => {
      if (s.type === "transport" && s.selectedCandidatePairId) par = stats.get(s.selectedCandidatePairId);
    });
    if (!par) stats.forEach((s) => {
      if (s.type === "candidate-pair" && s.state === "succeeded" && (s.selected || s.nominated)) par = s;
    });
    if (!par) return true;
    for (const c of [stats.get(par.remoteCandidateId), stats.get(par.localCandidateId)]) {
      if (!c) continue;
      if (c.candidateType === "relay" || c.candidateType === "srflx") return false;
      const a = c.address || c.ip;
      if (a && !enderecoLocal(a)) return false;
    }
    return true;
  } catch {
    return true; // sem estatísticas: o filtro de SDP já garante a rede local
  }
}

// ---------- sinalização ----------
async function api(params, corpo) {
  const url = API + "?" + new URLSearchParams(params);
  const opcoes = corpo
    ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(corpo) }
    : { cache: "no-store" };
  const r = await fetch(url, opcoes);
  if (!r.ok) throw new Error("sinalizacao-" + r.status);
  return r.json();
}

function novoId() {
  const b = new Uint8Array(8);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => (x % 36).toString(36)).join("") + Date.now().toString(36);
}

function gerarSala() {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return String(a[0] % 1000000).padStart(6, "0");
}

// ---------- tela acesa ----------
let wakeLock = null, querAcordado = false;
async function manterAcordado(ligar) {
  querAcordado = ligar;
  try {
    if (ligar && !wakeLock && "wakeLock" in navigator) {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLock.addEventListener("release", () => { wakeLock = null; });
    } else if (!ligar && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch { /* sem suporte ou negado */ }
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && querAcordado) manterAcordado(true);
});

// ---------- navegação ----------
const telas = ["tela-inicio", "tela-transmitir", "tela-entrar", "tela-assistindo"];
function mostrar(id) {
  telas.forEach((t) => { $("#" + t).hidden = t !== id; });
  window.scrollTo(0, 0);
}

/* ============================================================
   TRANSMISSOR (celular do quarto)
   ============================================================ */
const tx = { stream: null, sala: null, pcs: new Map(), ouvindo: false, timer: null, extraAte: 0, facing: "environment", aviso: "" };

function abrirVideo(facing) {
  return navigator.mediaDevices.getUserMedia({
    video: { facingMode: { ideal: facing }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 24 } },
  });
}

async function iniciarTransmissao() {
  if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) {
    alert("Este navegador não permite usar a câmera aqui. Use o Chrome (Android) ou Safari (iPhone) atualizado.");
    return;
  }
  mostrar("tela-transmitir");
  statusTx("Pedindo acesso à câmera e ao microfone…", "espera");
  try {
    const video = await abrirVideo(tx.facing);
    let audio = null;
    try {
      audio = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true },
      });
    } catch { /* segue só com vídeo */ }
    tx.stream = new MediaStream([...video.getTracks(), ...(audio ? audio.getTracks() : [])]);
    if (!audio) tx.aviso = "⚠️ Sem microfone: quem assiste não vai ouvir o bebê.";
  } catch (e) {
    statusTx("Não consegui abrir a câmera. Verifique a permissão do navegador e tente de novo.", "erro");
    return;
  }
  tx.stream.getTracks().forEach((t) => t.addEventListener("ended", () => {
    statusTx("A câmera ou o microfone foi interrompido. Toque em “Parar” e abra de novo.", "erro");
  }));
  $("#tx-video").srcObject = tx.stream;

  tx.sala = localStorage.getItem("sala") || gerarSala();
  localStorage.setItem("sala", tx.sala);
  $("#tx-codigo").textContent = tx.sala;
  manterAcordado(true);
  ouvir();
}

function conectados() {
  let n = 0;
  tx.pcs.forEach((pc) => { if (pc.connectionState === "connected") n++; });
  return n;
}

function statusTx(texto, tipo = "") {
  $("#tx-status").innerHTML = `<span class="pilula"><span class="ponto ${tipo}"></span>${texto}</span>`;
}

function atualizarTx() {
  if (!tx.stream) return;
  const n = conectados();
  let texto;
  if (n > 0) {
    texto = n === 1 ? "1 aparelho assistindo" : `${n} aparelhos assistindo`;
    if (tx.ouvindo) texto += " · aceitando outro aparelho";
    statusTx(texto + (tx.aviso ? "<br>" + tx.aviso : ""), "ok");
  } else {
    statusTx("Aguardando alguém assistir…" + (tx.aviso ? "<br>" + tx.aviso : ""), "espera");
  }
  $("#btn-mais-aparelho").hidden = !(n > 0 && !tx.ouvindo);
  if (n === 0 && !tx.ouvindo) ouvir(); // alguém caiu: volta a aceitar conexões
}

function ouvir() {
  if (tx.ouvindo || !tx.stream) return;
  tx.ouvindo = true;
  atualizarTx();
  ciclo();
}

function pararDeOuvir() {
  tx.ouvindo = false;
  clearTimeout(tx.timer);
  atualizarTx();
}

async function ciclo() {
  if (!tx.ouvindo || !tx.stream) return;
  // Com alguém assistindo, para de consultar o servidor (economiza bateria e requisições).
  if (conectados() > 0 && Date.now() > tx.extraAte) { pararDeOuvir(); return; }
  try {
    const { ofertas } = await api({ sala: tx.sala, tipo: "ofertas" });
    ofertas.forEach(atenderOferta);
  } catch {
    if (conectados() === 0) statusTx("Sem internet para parear. Quem já está assistindo continua funcionando.", "erro");
  }
  if (tx.ouvindo) tx.timer = setTimeout(ciclo, 2000);
}

async function atenderOferta({ id, sdp }) {
  if (!tx.stream) return;
  tx.pcs.get(id)?.close();
  const pc = new RTCPeerConnection(RTC_CONFIG);
  tx.pcs.set(id, pc);
  const remover = () => { pc.close(); if (tx.pcs.get(id) === pc) tx.pcs.delete(id); atualizarTx(); };
  let quedaTimer = null;

  tx.stream.getTracks().forEach((t) => pc.addTrack(t, tx.stream));
  pc.addEventListener("connectionstatechange", async () => {
    const st = pc.connectionState;
    clearTimeout(quedaTimer);
    if (st === "connected") {
      if (!(await rotaEhLocal(pc))) {
        tx.aviso = "⚠️ Um aparelho fora da sua rede tentou conectar e foi bloqueado.";
        remover();
        return;
      }
    } else if (st === "disconnected") {
      quedaTimer = setTimeout(() => { if (pc.connectionState !== "connected") remover(); }, 10000);
    } else if (st === "failed" || st === "closed") {
      remover();
      return;
    }
    atualizarTx();
  });

  try {
    const oferta = filtrarSDP(sdp);
    if (!temCandidatos(oferta)) { remover(); return; }
    await pc.setRemoteDescription({ type: "offer", sdp: oferta });
    await pc.setLocalDescription(await pc.createAnswer());
    await aguardarICE(pc);
    const resposta = filtrarSDP(pc.localDescription.sdp);
    if (!temCandidatos(resposta)) {
      tx.aviso = "⚠️ Este celular não parece estar conectado a um Wi-Fi.";
      remover();
      return;
    }
    await api({ sala: tx.sala }, { tipo: "resposta", id, sdp: resposta });
  } catch {
    remover();
  }
}

async function trocarCamera() {
  if (!tx.stream) return;
  const btn = $("#btn-trocar-camera");
  btn.disabled = true;
  const anterior = tx.facing;
  tx.facing = anterior === "environment" ? "user" : "environment";
  // Muitos celulares não abrem duas câmeras ao mesmo tempo: fecha a atual primeiro.
  tx.stream.getVideoTracks().forEach((t) => { t.stop(); tx.stream.removeTrack(t); });
  let novo;
  try {
    novo = (await abrirVideo(tx.facing)).getVideoTracks()[0];
  } catch {
    tx.facing = anterior;
    novo = (await abrirVideo(tx.facing)).getVideoTracks()[0];
  }
  tx.stream.addTrack(novo);
  for (const pc of tx.pcs.values()) {
    for (const s of pc.getSenders()) {
      if (s.track?.kind === "video") await s.replaceTrack(novo).catch(() => {});
    }
  }
  $("#tx-video").srcObject = tx.stream;
  btn.disabled = false;
}

function pararTransmissao() {
  pararDeOuvir();
  tx.pcs.forEach((pc) => pc.close());
  tx.pcs.clear();
  tx.stream?.getTracks().forEach((t) => t.stop());
  tx.stream = null;
  tx.aviso = "";
  $("#tx-video").srcObject = null;
  manterAcordado(false);
  mostrar("tela-inicio");
}

/* ============================================================
   VISUALIZADOR (celular de quem assiste)
   ============================================================ */
const rx = {
  pc: null, sala: null, ativo: false, conectado: false, mudo: false,
  tentativa: null, timeoutConexao: null, queda: null, falhas: 0,
  audioCtx: null, medidorToken: 0, alarmeTimer: null, silenciado: false,
};

function statusRx(curto, centro, tipo) {
  $("#rx-status-curto").textContent = curto;
  $("#rx-ponto").className = "ponto " + (tipo || "");
  const m = $("#mensagem-centro");
  m.textContent = centro || "";
  m.hidden = !centro;
}

function iniciarAssistir() {
  const sala = $("#rx-codigo").value.replace(/\D/g, "");
  if (sala.length !== 6) { $("#rx-erro").textContent = "O código tem 6 números."; return; }
  if (!window.RTCPeerConnection) { $("#rx-erro").textContent = "Este navegador não suporta vídeo ao vivo."; return; }
  $("#rx-erro").textContent = "";
  rx.sala = sala;
  localStorage.setItem("salaAssistir", sala);
  rx.ativo = true;
  rx.falhas = 0;
  rx.silenciado = false;
  // Pede permissão para avisar por notificação se a conexão cair com o app em segundo plano.
  if ("Notification" in window && Notification.permission === "default") {
    try { Notification.requestPermission().catch(() => {}); } catch {}
  }
  // Criado aqui (no toque do usuário) para o navegador liberar som e alarme.
  try {
    rx.audioCtx = rx.audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    rx.audioCtx.resume();
  } catch { /* sem Web Audio */ }
  mostrar("tela-assistindo");
  manterAcordado(true);
  conectar();
}

function limparPC() {
  clearTimeout(rx.tentativa); clearTimeout(rx.timeoutConexao); clearTimeout(rx.queda);
  if (rx.pc) { rx.pc.close(); rx.pc = null; }
}

function agendar(ms) {
  clearTimeout(rx.tentativa);
  if (rx.ativo) rx.tentativa = setTimeout(conectar, ms);
}

function tentarDeNovo(curto, centro) {
  rx.falhas++;
  statusRx(curto, centro, "erro");
  // Recua aos poucos para não ficar martelando o servidor: 3s, 6s, … até 30s
  agendar(Math.min(30000, 3000 * rx.falhas));
}

async function conectar() {
  if (!rx.ativo) return;
  limparPC();
  if (!rx.conectado) statusRx("Procurando", "Procurando o celular do quarto…", "espera");

  const id = novoId();
  const pc = new RTCPeerConnection(RTC_CONFIG);
  rx.pc = pc;
  pc.addTransceiver("video", { direction: "recvonly" });
  pc.addTransceiver("audio", { direction: "recvonly" });

  // Vídeo e áudio em elementos separados: o <video> fica mudo (pode pausar ou ir
  // para a janela flutuante) e o <audio> continua tocando com o app em segundo plano.
  pc.addEventListener("track", (e) => {
    const s = new MediaStream([e.track]);
    if (e.track.kind === "video") {
      $("#rx-video").srcObject = s;
    } else {
      $("#rx-audio").srcObject = s;
      iniciarMedidor(s);
    }
    tocar();
  });

  pc.addEventListener("connectionstatechange", async () => {
    if (pc !== rx.pc) return;
    const st = pc.connectionState;
    clearTimeout(rx.queda);
    if (st === "connected") {
      clearTimeout(rx.timeoutConexao);
      if (!(await rotaEhLocal(pc))) {
        rx.ativo = false;
        limparPC();
        statusRx("Bloqueado", "Conexão bloqueada: os aparelhos não estão na mesma rede.", "erro");
        return;
      }
      rx.conectado = true;
      rx.falhas = 0;
      pararAlarme();
      fecharNotificacao();
      statusRx("Ao vivo", "", "ok");
      atualizarMediaSession();
    } else if (st === "disconnected") {
      statusRx("Sinal instável", "", "espera");
      rx.queda = setTimeout(() => { if (pc === rx.pc && pc.connectionState !== "connected") perdeuConexao(); }, 4000);
    } else if (st === "failed") {
      perdeuConexao();
    }
  });

  try {
    await pc.setLocalDescription(await pc.createOffer());
    await aguardarICE(pc);
    if (pc !== rx.pc) return;
    const oferta = filtrarSDP(pc.localDescription.sdp);
    if (!temCandidatos(oferta)) {
      tentarDeNovo("Sem rede", "Este celular não parece estar num Wi-Fi. Conecte-se ao mesmo Wi-Fi do celular do quarto.");
      return;
    }
    await api({ sala: rx.sala }, { tipo: "oferta", id, sdp: oferta });
    const resposta = await esperarResposta(id, pc);
    if (pc !== rx.pc || !rx.ativo) return;
    if (!resposta) {
      tentarDeNovo("Não encontrado", "Não achei o celular do quarto. Ele está com a transmissão aberta? Tentando de novo…");
      return;
    }
    await pc.setRemoteDescription({ type: "answer", sdp: filtrarSDP(resposta) });
    if (!rx.conectado) statusRx("Conectando", "Conectando…", "espera");
    rx.timeoutConexao = setTimeout(() => {
      if (pc === rx.pc && pc.connectionState !== "connected") {
        tentarDeNovo("Sem conexão", "Achei o celular do quarto, mas não consegui conectar. Os dois estão no mesmo Wi-Fi? (Redes de visitante costumam bloquear isso.)");
      }
    }, 15000);
  } catch (e) {
    if (pc !== rx.pc) return;
    tentarDeNovo("Sem internet", "Sem internet para parear os aparelhos. Tentando de novo…");
  }
}

async function esperarResposta(id, pc) {
  const fim = Date.now() + 15000;
  while (Date.now() < fim && pc === rx.pc && rx.ativo) {
    try {
      const { sdp } = await api({ sala: rx.sala, tipo: "resposta", id });
      if (sdp) return sdp;
    } catch { /* tenta de novo */ }
    await espera(1000);
  }
  return null;
}

function perdeuConexao() {
  if (rx.conectado) { tocarAlarme(); notificarQueda(); }
  rx.conectado = false;
  $("#btn-ativar-som").hidden = true;
  statusRx("Reconectando", "Conexão perdida. Reconectando…", "erro");
  atualizarMediaSession();
  agendar(1500);
}

async function tocar() {
  const v = $("#rx-video"), a = $("#rx-audio");
  v.muted = true;
  if (v.srcObject) v.play().catch(() => {});
  if (a.srcObject) {
    a.muted = rx.mudo;
    try {
      await a.play();
      $("#btn-ativar-som").hidden = true;
    } catch {
      // Navegador bloqueou som automático: pede um toque.
      $("#btn-ativar-som").hidden = rx.mudo;
    }
  }
  atualizarMediaSession();
}

/* ---------- segundo plano ---------- */

// Controles de mídia do sistema (notificação / tela de bloqueio). Também ajuda o
// navegador a entender que é uma reprodução ativa e não pausar o som.
function atualizarMediaSession() {
  if (!("mediaSession" in navigator)) return;
  const ms = navigator.mediaSession;
  if (!rx.ativo) { ms.metadata = null; ms.playbackState = "none"; return; }
  try {
    ms.metadata = new MediaMetadata({
      title: "Quarto do bebê",
      artist: rx.conectado ? (rx.mudo ? "Ao vivo · som desligado" : "Ao vivo") : "Reconectando…",
      album: "Babá Eletrônica",
      artwork: [
        { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
        { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
      ],
    });
    ms.playbackState = rx.mudo ? "paused" : "playing";
  } catch {}
}

function registrarAcoesDeMidia() {
  if (!("mediaSession" in navigator)) return;
  const acao = (nome, fn) => { try { navigator.mediaSession.setActionHandler(nome, fn); } catch {} };
  acao("play", () => { rx.mudo = false; atualizarBotaoSom(); tocar(); });
  acao("pause", () => { rx.mudo = true; atualizarBotaoSom(); tocar(); });
  acao("stop", () => sairAssistir());
  // Chrome: entra sozinho na janela flutuante ao sair da aba, quando suportado.
  acao("enterpictureinpicture", () => abrirJanelaFlutuante());
}

function suportaJanelaFlutuante() {
  const v = $("#rx-video");
  return !!(document.pictureInPictureEnabled || typeof v.webkitSetPresentationMode === "function");
}

async function abrirJanelaFlutuante() {
  const v = $("#rx-video");
  try {
    if (document.pictureInPictureElement) { await document.exitPictureInPicture(); return; }
    if (v.webkitPresentationMode === "picture-in-picture") { v.webkitSetPresentationMode("inline"); return; }
    if (v.paused) await v.play().catch(() => {});
    if (v.requestPictureInPicture) await v.requestPictureInPicture();
    else v.webkitSetPresentationMode?.("picture-in-picture");
  } catch { /* navegador recusou (ex.: vídeo ainda sem imagem) */ }
}

async function notificarQueda() {
  if (!document.hidden || !("Notification" in window) || Notification.permission !== "granted") return;
  const titulo = "⚠️ Conexão com o quarto perdida";
  const opcoes = {
    body: "O celular do quarto parou de transmitir. Tentando reconectar…",
    tag: "baba-queda", renotify: true, requireInteraction: true,
    vibrate: [400, 200, 400, 200, 400], icon: "/icon-192.png", badge: "/icon-192.png",
  };
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) await reg.showNotification(titulo, opcoes);
    else new Notification(titulo, opcoes);
  } catch {}
}

async function fecharNotificacao() {
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    (await reg?.getNotifications({ tag: "baba-queda" }))?.forEach((n) => n.close());
  } catch {}
}

document.addEventListener("visibilitychange", () => {
  if (!rx.ativo || document.visibilityState !== "visible") return;
  // Voltou para o app: retoma o player e, se caiu enquanto estava fora, reconecta já
  // (em segundo plano o navegador atrasa os timers de reconexão).
  tocar();
  fecharNotificacao();
  if (!rx.conectado && rx.pc?.connectionState !== "connecting") agendar(0);
});

function iniciarMedidor(stream) {
  const token = ++rx.medidorToken;
  const barra = $("#nivel");
  if (!rx.audioCtx) return;
  try {
    const fonte = rx.audioCtx.createMediaStreamSource(stream);
    const analisador = rx.audioCtx.createAnalyser();
    analisador.fftSize = 512;
    fonte.connect(analisador);
    const buf = new Uint8Array(analisador.fftSize);
    const loop = () => {
      if (token !== rx.medidorToken) { fonte.disconnect(); return; }
      analisador.getByteTimeDomainData(buf);
      let soma = 0;
      for (const v of buf) { const x = (v - 128) / 128; soma += x * x; }
      const rms = Math.sqrt(soma / buf.length);
      barra.style.width = Math.min(100, rms * 400) + "%";
      barra.style.background = rms > 0.15 ? "var(--lua)" : "var(--ok)";
      requestAnimationFrame(loop);
    };
    loop();
  } catch { /* medidor é só um extra */ }
}

function bip() {
  const ctx = rx.audioCtx;
  if (!ctx) return;
  try {
    ctx.resume();
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = "square";
    o.frequency.value = 880;
    g.gain.setValueAtTime(0.25, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.5);
    o.connect(g).connect(ctx.destination);
    o.start();
    o.stop(ctx.currentTime + 0.5);
  } catch {}
}

function tocarAlarme() {
  if (rx.silenciado) return;
  $("#alarme").hidden = false;
  clearInterval(rx.alarmeTimer);
  const tocarUmaVez = () => { bip(); navigator.vibrate?.([400, 200, 400]); };
  tocarUmaVez();
  rx.alarmeTimer = setInterval(tocarUmaVez, 2500);
}

function pararAlarme() {
  clearInterval(rx.alarmeTimer);
  rx.alarmeTimer = null;
  $("#alarme").hidden = true;
  navigator.vibrate?.(0);
}

function sairAssistir() {
  rx.ativo = false;
  rx.conectado = false;
  rx.medidorToken++;
  limparPC();
  pararAlarme();
  $("#rx-video").srcObject = null;
  $("#rx-audio").srcObject = null;
  if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
  fecharNotificacao();
  atualizarMediaSession();
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  manterAcordado(false);
  mostrar("tela-inicio");
}

/* ============================================================
   Ligações dos botões
   ============================================================ */
$("#btn-ir-transmitir").onclick = iniciarTransmissao;
$("#btn-parar-tx").onclick = pararTransmissao;
$("#btn-trocar-camera").onclick = trocarCamera;
$("#btn-escuro").onclick = () => { $("#escuro").hidden = false; };
$("#escuro").onclick = () => { $("#escuro").hidden = true; };
$("#btn-mais-aparelho").onclick = () => { tx.extraAte = Date.now() + 2 * 60 * 1000; ouvir(); };
$("#btn-novo-codigo").onclick = () => {
  if (!confirm("Gerar um código novo? Quem já está assistindo continua conectado, mas para reconectar vai precisar do código novo.")) return;
  tx.sala = gerarSala();
  localStorage.setItem("sala", tx.sala);
  $("#tx-codigo").textContent = tx.sala;
};

$("#btn-ir-assistir").onclick = () => {
  const salva = localStorage.getItem("salaAssistir");
  if (salva && !$("#rx-codigo").value) $("#rx-codigo").value = salva;
  mostrar("tela-entrar");
  $("#rx-codigo").focus();
};
$("#btn-voltar-entrar").onclick = () => mostrar("tela-inicio");
$("#btn-assistir").onclick = iniciarAssistir;
$("#rx-codigo").addEventListener("input", (e) => { e.target.value = e.target.value.replace(/\D/g, "").slice(0, 6); });
$("#rx-codigo").addEventListener("keydown", (e) => { if (e.key === "Enter") iniciarAssistir(); });
$("#btn-sair-rx").onclick = sairAssistir;
$("#btn-silenciar").onclick = () => { rx.silenciado = true; pararAlarme(); };
$("#btn-ativar-som").onclick = () => { rx.mudo = false; rx.audioCtx?.resume(); atualizarBotaoSom(); tocar(); };
$("#btn-som").onclick = () => { rx.mudo = !rx.mudo; atualizarBotaoSom(); tocar(); };
$("#btn-pip").onclick = abrirJanelaFlutuante;
$("#btn-pip").hidden = !suportaJanelaFlutuante();
$("#rx-video").autoPictureInPicture = true; // Safari/iPhone: vira janela flutuante ao sair do app
registrarAcoesDeMidia();
function atualizarBotaoSom() { $("#btn-som").textContent = rx.mudo ? "🔇 Som desligado" : "🔊 Som ligado"; }
$("#rx-brilho").oninput = (e) => { $("#rx-video").style.filter = `brightness(${e.target.value})`; };
$("#btn-tela-cheia").onclick = () => {
  const el = $("#palco");
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else if (el.requestFullscreen) el.requestFullscreen().catch(() => {});
  else $("#rx-video").webkitEnterFullscreen?.();
};

// Link direto com o código: /?sala=123456
const salaURL = new URLSearchParams(location.search).get("sala");
if (/^\d{6}$/.test(salaURL || "")) {
  $("#rx-codigo").value = salaURL;
  mostrar("tela-entrar");
}

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}

/* ---------- Instalar como app (tela inicial) ---------- */
const instalado = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const ua = navigator.userAgent;
const ehIOS = /iphone|ipad|ipod/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const ehAndroid = /android/i.test(ua);
let promptInstalar = null;
let dispensado = false;
try { dispensado = Date.now() < +(localStorage.getItem("baba-instalar-ate") || 0); } catch {}

function comoInstalar() {
  if (ehIOS) {
    if (/CriOS|FxiOS|EdgiOS/.test(ua)) return "Para instalar: toque em Compartilhar (o quadrado com a seta, na barra de endereço) e depois em “Adicionar à Tela de Início”.";
    return "Para instalar no iPhone: toque em Compartilhar (o quadrado com a seta, na barra de baixo) e depois em “Adicionar à Tela de Início”.";
  }
  if (ehAndroid) {
    if (/SamsungBrowser/.test(ua)) return "Para instalar: toque no menu (☰) e depois em “Adicionar página a” → “Tela inicial”.";
    if (/Firefox/.test(ua)) return "Para instalar: toque no menu (⋮) e depois em “Instalar” ou “Adicionar à tela inicial”.";
    return "Para instalar: toque no menu (⋮) do navegador e depois em “Instalar app” ou “Adicionar à tela inicial”.";
  }
  return "Para instalar no computador: clique no ícone de instalar na barra de endereço do navegador. No celular, abra este endereço e use o menu do navegador.";
}

function mostrarInstalar(forcar) {
  if (instalado || (dispensado && !forcar)) return;
  if (promptInstalar) {
    $("#install-txt").textContent = "Instale a Babá Eletrônica na tela inicial para abrir como um app.";
    $("#btn-instalar").hidden = false;
  } else {
    $("#install-txt").textContent = comoInstalar();
    $("#btn-instalar").hidden = true;
  }
  $("#install").hidden = false;
  if (forcar) $("#install").scrollIntoView({ behavior: "smooth", block: "center" });
}

window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); promptInstalar = e; mostrarInstalar(false); });
$("#btn-instalar").onclick = async () => {
  if (!promptInstalar) return;
  promptInstalar.prompt();
  const r = await promptInstalar.userChoice.catch(() => null);
  promptInstalar = null;
  if (r?.outcome === "accepted") $("#install").hidden = true;
  else mostrarInstalar(true);
};
$("#btn-instalar-x").onclick = () => {
  $("#install").hidden = true;
  try { localStorage.setItem("baba-instalar-ate", String(Date.now() + 7 * 864e5)); } catch {}
};
window.addEventListener("appinstalled", () => { $("#install").hidden = true; $("#btn-como-instalar").hidden = true; });
// Se o navegador não oferecer o botão automático, mostra as instruções do menu.
setTimeout(() => mostrarInstalar(false), 2500);
if (instalado) $("#btn-como-instalar").hidden = true;
$("#btn-como-instalar").onclick = () => mostrarInstalar(true);
