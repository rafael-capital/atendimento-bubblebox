// ==========================================
// VIGIA DAS LOJAS (sem IA)
// ==========================================
// Avisa o Rafael no WhatsApp quando (pedido dele em 15/12/2026):
// - uma máquina fica "ocupada" por 10 min sem compra nos 10 min anteriores (na prática:
//   soltou a fonte que liga a máquina ao totem; o totem segue normal e a máquina fica presa em "ocupada");
// - uma máquina perde o sinal sozinha por mais de 10 min;
// - o totem desconecta;
// - o controle RF que fecha o portão fica desconectado por mais de 5 min.
// Totem e TODAS as máquinas da loja fora por 5 min: reinicia o totem pelo interruptor (lojas em REINICIA_TOTEM).
// Quem confere a condição e aciona é o painel da Bubble, na hora; uma tentativa por queda.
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
const REINICIA_TOTEM = { 448: 'centro' }; // lojas com interruptor inteligente no totem
const ESPERA_REINICIO_MS = 5 * 60e3;
const ESPERA_VOLTA_MS = 5 * 60e3;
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

function criarVigia({ vmlavKey, portoesUrl, portoesToken, manutencao = [2502], reiniciarTotem, enviar, anotarErro = () => {}, log = console }) {
  let avisados = new Set();   // problemas em andamento que o Rafael já sabe
  let primeira = true;        // acabou de ligar: máquina parada há mais tempo já foi avisada antes do reinício
  const rfForaDesde = {};     // idLavanderia -> primeira leitura desconectada
  const falhas = { vmlav: 0, portoes: 0 };
  const quedas = {};          // idLavanderia -> { desde, feitoEm, cobrado, dito } da queda atual do totem
  const voltouApos = {};      // idLavanderia -> hora do reinício que trouxe o totem de volta
  const semCompra = new Map(); // idMaquina -> { nome, loja } avisadas e ainda ocupadas: aceitam a resposta "fui eu"
  const ignoradas = new Set(); // idMaquina que o Rafael disse que ligou; vale até ela ficar livre
  const fila = [];            // resultado do reinício: fica aqui até a mensagem sair

  const pedirReinicio = reiniciarTotem || (async (loja) => {
    const r = await fetch(new URL(`totem/${loja}/reiniciar`, portoesUrl), { method: 'POST', headers: { 'x-avisos-token': portoesToken }, signal: AbortSignal.timeout(120000) });
    if (!r.ok) throw new Error(`painel respondeu ${r.status}`);
    return r.json();
  });

  async function cuidarDoTotem(fora, agora) {
    if (!portoesUrl && !reiniciarTotem) return;
    for (const [id, loja] of Object.entries(REINICIA_TOTEM)) {
      if (!fora.has(Number(id))) {
        if (quedas[id] && quedas[id].feitoEm && !quedas[id].cobrado) voltouApos[id] = quedas[id].feitoEm;
        delete quedas[id];
        continue;
      }
      delete voltouApos[id];
      const q = quedas[id] = quedas[id] || { desde: +agora };
      const nome = UNIDADES[id];
      if (q.feitoEm) {
        if (!q.cobrado && agora - q.feitoEm >= ESPERA_VOLTA_MS) {
          q.cobrado = true;
          fila.push(`🚨 *${nome}*: reiniciei o totem às ${quando(q.feitoEm, agora)}, mas não deu certo: ele não voltou em 5 min. Precisa olhar na loja.`);
        }
        continue;
      }
      if (q.parado || agora - q.desde < ESPERA_REINICIO_MS) continue;
      let r;
      try { r = await pedirReinicio(loja); } catch (err) {
        // Sem resposta não sei se acionou. O painel não repete em menos de 30 min, então tentar de novo é seguro.
        log.error(`⚠️  Vigia (reinício do totem): ${err.message}`);
        anotarErro('vigia totem', err);
        r = { feito: false, motivo: 'painel sem resposta' };
      }
      if (r.feito || r.motivo === 'reiniciado há pouco') {
        q.feitoEm = +agora;
        if (r.feito) fila.push(`🔄 *${nome}*: o totem e todas as máquinas estavam desconectados, então reiniciei o totem pelo interruptor às ${quando(agora, agora)}. Te aviso se ele voltar ou não.`);
        continue;
      }
      const textos = {
        'interruptor desconectado': 'não consegui reiniciar o totem: o interruptor também está sem conexão. Pode ser falta de internet ou de energia na loja. Sigo tentando.',
        'interruptor desligado': 'não reiniciei o totem porque o interruptor dele está desligado. Para ligar: painel, Lojas, Centro, Ligar totem.',
        'há máquina conectada': 'não reiniciei o totem porque ainda há máquina conectada.',
        'todas as lojas fora': 'não reiniciei o totem porque as três lojas apareceram fora ao mesmo tempo. Parece falha da VMLav, não do totem.',
        'não desligou': 'tentei reiniciar o totem, mas o interruptor não respondeu.',
        'não religou': 'desliguei o totem para reiniciar e *não consegui ligar de novo*. Ligue pelo painel (Lojas, Centro, Ligar totem) ou pelo app Tuya.',
        'painel sem resposta': 'não consegui pedir o reinício do totem: o painel não respondeu. Sigo tentando.',
      };
      // Acionou e falhou: não insiste sozinho, é com o Rafael.
      if (r.motivo === 'não desligou' || r.motivo === 'não religou') q.parado = true;
      if (textos[r.motivo] && q.dito !== r.motivo) { q.dito = r.motivo; fila.push(`${r.motivo === 'não religou' ? '🚨' : '⚠️'} *${nome}*: ${textos[r.motivo]}`); }
    }
  }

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
        const auto = REINICIA_TOTEM[idLoja] && (portoesUrl || reiniciarTotem) && !quedas[idLoja];
        problemas.push({ id: `totem|${idLoja}`, texto: `🚨 *${UNIDADES[idLoja]}: totem desconectado*\n`
          + (t.ultimaComunicacao ? `Último contato às ${quando(utc(t.ultimaComunicacao), agora)}.` : 'Sem registro de contato.')
          + ' As máquinas dessa loja também ficam sem sinal.'
          + (auto ? ' Se todas continuarem desconectadas, em 5 min eu reinicio o totem pelo interruptor.' : '') });
      }
      await cuidarDoTotem(fora, agora);
      const ativas = v.estados.filter((e) => !manutencao.includes(e.idMaquina) && !fora.has(e.idLavanderia));
      const porLoja = (tipo, itens, texto) => {
        for (const idLoja of new Set(itens.map((e) => e.idLavanderia))) {
          const daLoja = itens.filter((e) => e.idLavanderia === idLoja).sort((a, b) => (chave(a.maquina) < chave(b.maquina) ? -1 : 1));
          const item = (e) => ({ id: `${tipo}|${idLoja}|${e.idMaquina}|${e.dataInicio}`, e });
          problemas.push({ ids: daLoja.map(item), loja: UNIDADES[idLoja], texto });
        }
      };
      const desde = (es) => lista(es.map((e) => `${bonito(e.maquina)} (desde ${quando(utc(e.dataInicio), agora)})`));
      // Ficou livre: acabou o ciclo que ele ligou. Da próxima vez volta a avisar.
      for (const e of v.estados) if (!e.dataTermino && e.estado === 'OPERACIONAL') { semCompra.delete(e.idMaquina); ignoradas.delete(e.idMaquina); }
      porLoja('semcompra', ocupadasSemCompra(ativas, v.vendas, agora).filter((e) => !ignoradas.has(e.idMaquina)), (loja, es) =>
        `⚠️ *${loja}: ${es.length > 1 ? 'máquinas ocupadas' : 'máquina ocupada'} sem compra*\n${desde(es)}.\nNão há compra nos 10 min anteriores. A fonte entre a máquina e o totem pode ter desconectado. Vale olhar na câmera.\nSe foi você que ligou sem usar o totem, responda *fui eu*.`);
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

    if (primeira && v) {
      primeira = false;
      const jaAvisada = TOLERANCIA_MAQUINA_MS + 2 * INTERVALO_MS;
      problemas.flatMap((pr) => pr.ids || []).filter((x) => agora - utc(x.e.dataInicio) > jaAvisada).forEach((x) => avisados.add(x.id));
    }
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
      if (tipo === 'totem') textos.push(`✅ *${UNIDADES[loja]}*: totem conectado de novo${voltouApos[loja] ? `, depois do reinício das ${quando(voltouApos[loja], agora)}. Deu certo!` : '.'}`);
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
    const daFila = fila.length;
    const texto = [...textos, ...fila].join('\n\n');
    if (texto) await enviar(texto);
    fila.splice(0, daFila);
    avisados = seguem;
    for (const pr of problemas) {
      for (const { id, e } of pr.ids || []) if (id.startsWith('semcompra|')) semCompra.set(e.idMaquina, { nome: bonito(e.maquina), loja: pr.loja });
    }
    return texto || null;
  }

  /**
   * Resposta do Rafael a um aviso de "ocupada sem compra". `perguntar(system, texto)` é o Claude.
   * Devolve o que responder, ou null se a mensagem não é sobre isso (segue o atendimento normal).
   */
  async function responder(texto, citada, perguntar) {
    if (!semCompra.size) return null;
    const abertas = [...semCompra].map(([id, m]) => ({ id, maquina: `${m.nome} (${m.loja})` }));
    let r;
    try {
      const saida = await perguntar(
        'O dono de uma lavanderia recebeu no WhatsApp um aviso de que há máquinas ocupadas sem compra registrada. Classifique a mensagem dele.\n'
        + `Máquinas com aviso em aberto: ${JSON.stringify(abertas)}\n`
        + 'intencao: "fui_eu" se ele diz que ele ou a equipe ligou a máquina sem o totem, que foi limpeza, teste ou manutenção, que está tudo certo ou que pode ignorar; '
        + '"nao_fui_eu" se ele diz que não foi ele ou que não sabe o motivo; "outro" para qualquer outro assunto, pergunta, agradecimento ou comando.\n'
        + 'ids: os ids das máquinas a que ele se refere; se ele não especificar e não citar um aviso, todas.\n'
        + 'Responda só com JSON: {"intencao":"...","ids":[...]}',
        (citada ? `Aviso que ele citou ao responder:\n${citada}\n\n` : '') + `Mensagem dele:\n${texto}`);
      r = JSON.parse(saida.slice(saida.indexOf('{'), saida.lastIndexOf('}') + 1));
    } catch (err) {
      log.error('⚠️  Vigia (resposta do Rafael):', err.message);
      r = { intencao: /^\W*(fui eu|eu que liguei|pode ignorar)\W*$/i.test(texto) ? 'fui_eu' : 'outro' };
    }
    if (r.intencao !== 'fui_eu' && r.intencao !== 'nao_fui_eu') return null;
    const citadas = Array.isArray(r.ids) ? r.ids.map(Number).filter((id) => semCompra.has(id)) : [];
    const ids = citadas.length ? citadas : [...semCompra.keys()];
    const nomes = lista(ids.map((id) => `${semCompra.get(id).nome} (${semCompra.get(id).loja})`));
    if (r.intencao === 'nao_fui_eu') return `Entendi. Então vale conferir: ${nomes}. Olhe na câmera se está rodando de verdade; se não estiver, a fonte entre a máquina e o totem pode ter soltado.`;
    ids.forEach((id) => { ignoradas.add(id); semCompra.delete(id); });
    return `👍 Combinado, foi você. Vou ignorar agora: ${nomes}. Quando terminar, volto a monitorar normalmente.`;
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

  return { rodada, responder, iniciar, temAberto: () => semCompra.size > 0 };
}

module.exports = { criarVigia, ocupadasSemCompra };
