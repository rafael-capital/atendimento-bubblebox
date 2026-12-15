// ==========================================
// VIGIA DAS LOJAS (sem IA)
// ==========================================
// Avisa o Rafael no WhatsApp quando (pedido dele em 15/12/2026):
// - uma máquina fica "ocupada" por 10 min sem compra nos 10 min anteriores (na prática:
//   soltou a fonte que liga a máquina ao totem; o totem segue normal e a máquina fica presa em "ocupada");
// - uma máquina perde o sinal sozinha por mais de 10 min;
// - o totem desconecta;
// - o controle RF que fecha o portão fica desconectado por mais de 5 min.
//
// Totem: ele só fala com a VMLav quando algo acontece ou a cada ~30 min, então silêncio curto é normal.
// Quem decide a queda é o estado da VMLav, que costuma mudar ~35 min depois do último contato.
// Não dá pra saber antes disso sem alarme falso.

const VMLAV_API = 'https://apps.vmhub.vmtecnologia.io/vmlav/api/externa/v1';
const UNIDADES = { 448: 'Centro', 1761: 'Jardim Simus', 2739: 'Vila Olímpia' };
const TOLERANCIA_PORTAO_MS = 5 * 60e3;
const TOLERANCIA_MAQUINA_MS = 10 * 60e3;
// Compra vale se saiu até 10 min antes de a máquina ocupar (no histórico, quase sempre até 2 min).
// Cliente que paga e demora a ligar deixa a máquina RESERVADA: aí os 10 min contam da reserva.
const COMPRA_ANTES_MS = 10 * 60e3;
const OLHAR_ATRAS_MS = 24 * 3600e3;
const INTERVALO_MS = 2 * 60e3;
const FALHAS_PRA_AVISAR = 15; // ~30 min sem conseguir vigiar

const utc = (s) => new Date(/(Z|[+-]\d\d:?\d\d)$/i.test(String(s)) ? s : `${s}Z`);
const isoZ = (t) => new Date(t).toISOString().slice(0, 19) + 'Z';
const quando = (t, agora) => {
  const br = (x) => new Date(new Date(x).getTime() - 3 * 3600e3).toISOString();
  const s = br(t);
  return s.slice(0, 10) === br(agora).slice(0, 10) ? s.slice(11, 16) : `${s.slice(8, 10)}/${s.slice(5, 7)} às ${s.slice(11, 16)}`;
};
const chave = (n) => String(n || '').toUpperCase().replace(/\b0+(\d)/g, '$1').trim();
const bonito = (n) => { const c = chave(n); return c.charAt(0) + c.slice(1).toLowerCase(); };
const lista = (nomes) => (nomes.length < 2 ? nomes.join('') : `${nomes.slice(0, -1).join(', ')} e ${nomes[nomes.length - 1]}`);

/** Períodos em andamento de um certo estado que já passaram da tolerância. */
function emAndamento(estados, quais, agora) {
  return estados.filter((e) => !e.dataTermino && quais.includes(e.estado) && UNIDADES[e.idLavanderia]
    && agora - utc(e.dataInicio) >= TOLERANCIA_MAQUINA_MS);
}

/** Máquinas ocupadas agora sem compra perto do início. */
function ocupadasSemCompra(estados, vendas, agora) {
  return emAndamento(estados, ['OCUPADO'], agora).filter((e) => {
    const ocupou = utc(e.dataInicio).getTime();
    const reserva = estados.find((r) => r.estado === 'RESERVADO' && r.idMaquina === e.idMaquina && r.dataTermino
      && Math.abs(utc(r.dataTermino) - ocupou) < 60e3);
    const inicio = reserva ? utc(reserva.dataInicio).getTime() : ocupou;
    return !vendas.some((v) => {
      const t = utc(v.data).getTime();
      return v.idLavanderia === e.idLavanderia && t >= inicio - COMPRA_ANTES_MS && t <= ocupou + TOLERANCIA_MAQUINA_MS
        && ((v.pedido && v.pedido.itens) || []).some((i) => chave(i.maquina) === chave(e.maquina));
    });
  });
}

function criarVigia({ vmlavKey, portoesUrl, portoesToken, manutencao = [2502], enviar, anotarErro = () => {}, log = console }) {
  let avisados = new Set();   // problemas em andamento que o Rafael já sabe
  const rfForaDesde = {};     // idLavanderia -> primeira leitura desconectada
  const falhas = { vmlav: 0, portoes: 0 };

  async function vmlav(caminho) {
    const r = await fetch(`${VMLAV_API}/${caminho}`, { headers: { 'x-api-key': vmlavKey }, signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(`VMLav respondeu ${r.status}`);
    const d = await r.json();
    if (!Array.isArray(d)) throw new Error('VMLav respondeu fora do formato');
    return d;
  }

  async function lerVmlav(agora) {
    const fim = encodeURIComponent(isoZ(+agora + 60e3));
    const periodo = (desde) => `pagina=0&quantidade=1000&dataInicio=${encodeURIComponent(isoZ(desde))}&dataTermino=${fim}`;
    const [pdvs, estados, vendas] = await Promise.all([
      vmlav('pdvs?pagina=0&quantidade=100'),
      vmlav(`estados-maquinas?${periodo(agora - OLHAR_ATRAS_MS)}`),
      vmlav(`vendas?somenteSucesso=true&${periodo(agora - OLHAR_ATRAS_MS - 3600e3)}`),
    ]);
    return { pdvs, estados, vendas };
  }

  async function lerPortoes() {
    const r = await fetch(portoesUrl, { headers: { 'x-avisos-token': portoesToken }, signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(`painel respondeu ${r.status}`);
    return r.json(); // [{ idLavanderia, online }]
  }

  const tentar = async (nome, fn) => {
    try { const d = await fn(); falhas[nome] = 0; return d; } catch (err) {
      falhas[nome]++;
      log.error(`⚠️  Vigia (${nome}): ${err.message} (falha ${falhas[nome]})`);
      if (falhas[nome] === 1) anotarErro(`vigia ${nome}`, err);
      return null;
    }
  };

  /** Uma rodada: o que é novo vira uma mensagem só. `dados` serve pros testes. */
  async function rodada(agora = new Date(), dados = null) {
    const v = dados ? dados.vmlav : await tentar('vmlav', () => lerVmlav(agora));
    const p = dados ? dados.portoes : portoesUrl ? await tentar('portoes', lerPortoes) : null;
    const problemas = []; // { id, texto } ou { ids, loja, texto() } quando agrupa máquinas
    const naoLidos = [];  // prefixos que não deu pra conferir agora: continuam como estavam

    if (v) {
      const fora = new Map(v.pdvs.filter((t) => t.ativo && UNIDADES[t.idLavanderia] && t.estado !== 'Em operação').map((t) => [t.idLavanderia, t]));
      for (const [idLoja, t] of fora) {
        problemas.push({ id: `totem|${idLoja}`, texto: `🚨 *${UNIDADES[idLoja]}: totem desconectado*\n`
          + (t.ultimaComunicacao ? `Último contato às ${quando(utc(t.ultimaComunicacao), agora)}.` : 'Sem registro de contato.')
          + ' As máquinas dessa loja também ficam sem sinal.' });
      }
      const ativas = v.estados.filter((e) => !manutencao.includes(e.idMaquina) && !fora.has(e.idLavanderia));
      const porLoja = (tipo, itens, texto) => {
        for (const idLoja of new Set(itens.map((e) => e.idLavanderia))) {
          const daLoja = itens.filter((e) => e.idLavanderia === idLoja).sort((a, b) => (chave(a.maquina) < chave(b.maquina) ? -1 : 1));
          const item = (e) => ({ id: `${tipo}|${idLoja}|${e.idMaquina}|${e.dataInicio}`, e });
          problemas.push({ ids: daLoja.map(item), loja: UNIDADES[idLoja], texto });
        }
      };
      const desde = (es) => lista(es.map((e) => `${bonito(e.maquina)} (desde ${quando(utc(e.dataInicio), agora)})`));
      porLoja('semcompra', ocupadasSemCompra(ativas, v.vendas, agora), (loja, es) =>
        `⚠️ *${loja}: ${es.length > 1 ? 'máquinas ocupadas' : 'máquina ocupada'} sem compra*\n${desde(es)}.\nNão há compra nos 10 min anteriores. A fonte entre a máquina e o totem pode ter desconectado. Vale olhar na câmera.`);
      porLoja('semsinal', emAndamento(ativas, ['OFF_LINE', 'FALHA_COMUNICACAO', 'DESLIGADO'], agora), (loja, es) =>
        `⚠️ *${loja}: ${es.length > 1 ? 'máquinas desconectadas' : 'máquina desconectada'}*\n${desde(es)}. O totem está conectado.`);
    } else naoLidos.push('totem|', 'semcompra|', 'semsinal|');

    if (p) {
      for (const { idLavanderia: id, online } of p) {
        if (online) { delete rfForaDesde[id]; continue; }
        rfForaDesde[id] = rfForaDesde[id] || +agora;
        if (agora - rfForaDesde[id] < TOLERANCIA_PORTAO_MS) continue;
        problemas.push({ id: `portao|${id}`, texto: `🚨 *${UNIDADES[id]}: controle do portão desconectado*\nSem sinal desde ${quando(rfForaDesde[id], agora)}. Sem ele o portão não fecha à distância: resolva antes da hora de fechar. Se caiu a internet ou a energia da loja, o totem também pode ter parado.` });
      }
    } else naoLidos.push('portao|');

    const seguem = new Set();
    const textos = [];
    for (const pr of problemas) {
      if (pr.ids) {
        pr.ids.forEach((x) => seguem.add(x.id));
        const novos = pr.ids.filter((x) => !avisados.has(x.id)).map((x) => x.e);
        if (novos.length) textos.push(pr.texto(pr.loja, novos));
      } else {
        seguem.add(pr.id);
        if (!avisados.has(pr.id)) textos.push(pr.texto);
      }
    }
    for (const id of avisados) {
      if (seguem.has(id)) continue;
      if (naoLidos.some((n) => id.startsWith(n))) { seguem.add(id); continue; }
      const [tipo, loja] = id.split('|');
      if (tipo === 'totem') textos.push(`✅ *${UNIDADES[loja]}*: totem conectado de novo.`);
      if (tipo === 'portao') textos.push(`✅ *${UNIDADES[loja]}*: controle do portão conectado de novo.`);
    }
    for (const [nome, oQue] of [['vmlav', 'o totem e as máquinas (a VMLav não responde)'], ['portoes', 'os controles dos portões']]) {
      const id = `cego|${nome}`;
      if (falhas[nome] >= FALHAS_PRA_AVISAR) {
        if (!avisados.has(id)) textos.push(`⚠️ *Vigia das lojas*\nHá cerca de 30 min não consigo conferir ${oQue}. Sigo tentando.`);
        seguem.add(id);
      }
    }

    // Primeiro envia, depois anota: se o envio falhar, a próxima rodada tenta de novo.
    const texto = textos.join('\n\n');
    if (texto) await enviar(texto);
    avisados = seguem;
    return texto || null;
  }

  function iniciar() {
    let ocupado = false;
    const tick = async () => {
      if (ocupado) return;
      ocupado = true;
      try { await rodada(); } catch (err) { log.error('⚠️  Vigia:', err.message); } finally { ocupado = false; }
    };
    setInterval(tick, INTERVALO_MS);
    tick();
  }

  return { rodada, iniciar };
}

module.exports = { criarVigia, ocupadasSemCompra };
