// Sinalização WebRTC: só troca os dados de conexão (SDP) entre os celulares.
// O vídeo e o áudio NUNCA passam por aqui — vão direto de um aparelho ao outro
// pela rede local. Os SDPs já chegam filtrados (só endereços de rede local).
import { getStore } from "@netlify/blobs";

const VALIDADE_MS = 30_000; // ofertas/respostas mais velhas que isso são descartadas

const json = (dados, status = 200) =>
  new Response(JSON.stringify(dados), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

export default async (req) => {
  const url = new URL(req.url);
  const sala = url.searchParams.get("sala") || "";
  if (!/^\d{6}$/.test(sala)) return json({ erro: "sala inválida" }, 400);

  const store = getStore({ name: "sinal", consistency: "strong" });

  if (req.method === "POST") {
    let corpo;
    try {
      corpo = await req.json();
    } catch {
      return json({ erro: "json inválido" }, 400);
    }
    const { tipo, id, sdp } = corpo || {};
    if (!["oferta", "resposta"].includes(tipo)) return json({ erro: "tipo inválido" }, 400);
    if (!/^[a-z0-9]{8,32}$/.test(id || "")) return json({ erro: "id inválido" }, 400);
    if (typeof sdp !== "string" || sdp.length > 20_000) return json({ erro: "sdp inválido" }, 400);

    const pasta = tipo === "oferta" ? "ofertas" : "respostas";
    await store.setJSON(`${sala}/${pasta}/${id}`, { sdp, t: Date.now() });
    return json({ ok: true });
  }

  if (req.method === "GET") {
    const tipo = url.searchParams.get("tipo");
    const agora = Date.now();

    if (tipo === "ofertas") {
      const { blobs } = await store.list({ prefix: `${sala}/ofertas/` });
      const ofertas = [];
      for (const { key } of blobs) {
        const dado = await store.get(key, { type: "json" });
        await store.delete(key);
        if (dado && agora - dado.t < VALIDADE_MS) {
          ofertas.push({ id: key.split("/").pop(), sdp: dado.sdp });
        }
      }
      return json({ ofertas });
    }

    if (tipo === "resposta") {
      const id = url.searchParams.get("id") || "";
      if (!/^[a-z0-9]{8,32}$/.test(id)) return json({ erro: "id inválido" }, 400);
      const chave = `${sala}/respostas/${id}`;
      const dado = await store.get(chave, { type: "json" });
      if (!dado) return json({ sdp: null });
      await store.delete(chave);
      return json({ sdp: agora - dado.t < VALIDADE_MS ? dado.sdp : null });
    }

    return json({ erro: "tipo inválido" }, 400);
  }

  return json({ erro: "método não permitido" }, 405);
};

export const config = { path: "/api/sinal" };
