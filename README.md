# Babá Eletrônica

Um celular transmite câmera + som do quarto, outro assiste ao vivo. **Só funciona com os dois na mesma rede Wi-Fi.**

## Como funciona
- WebRTC ponto a ponto, **sem STUN/TURN**: vídeo e áudio vão direto entre os aparelhos e não saem da rede local.
- Os dados de conexão são filtrados nos dois lados (só endereços privados: 192.168.x, 10.x, 172.16–31.x, `.local`, IPv6 local). Depois de conectar, cada lado confere a rota e derruba a conexão se não for local.
- `netlify/functions/sinal.mjs` (Netlify Functions + Blobs) só troca esses dados de pareamento. Quando alguém está assistindo, o transmissor para de consultar o servidor.

## Deploy no Netlify
Repositório no GitHub → "Add new project" no Netlify. O `netlify.toml` já configura tudo (publish `public`, funções em `netlify/functions`). O Netlify Blobs não precisa de configuração extra.

## Uso
1. No celular do quarto: **Este é o celular do quarto** → permitir câmera e microfone → anotar o código.
2. No outro: **Quero assistir** → digitar o código (ou abrir `/?sala=CODIGO`).
3. Deixe o celular do quarto no carregador e com o app aberto ("Apagar tela" deixa a tela preta sem parar a câmera).

Se a conexão cair, quem assiste ouve um alarme e o app reconecta sozinho.
