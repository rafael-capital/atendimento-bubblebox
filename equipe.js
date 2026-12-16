// ==========================================
// EQUIPE NO WHATSAPP (só Rafael e Nathalia)
// ==========================================
// Pedido do Rafael em 16/12/2026: os dois números dos avisos podem perguntar tudo o que o cliente pergunta,
// consultar a produção e dar ordens (fechar loja, reiniciar totem e lavadoras do Centro).
//
// Travas:
// - quem chama este módulo é o server.js, e só depois de reconhecer o número E achar a mensagem no WhatsApp;
// - a IA nunca aciona nada: ela só monta o pedido. O texto da confirmação e a execução são deste código;
// - toda ordem precisa de confirmação da mesma pessoa em até 5 min, e vale uma vez só;
// - falha de comunicação nunca é repetida sozinha: não dá para saber se o portão já andou.

const crypto = require('crypto');

const VMLAV_API = 'https://apps.vmhub.vmtecnologia.io/vmlav/api/externa/v1';
const LOJAS = { centro: { id: 448, nome: 'Centro' }, simus: { id: 1761, nome: 'Jardim Simus' }, itavuvu: { id: 2739, nome: 'Vila Olímpia (Itavuvu)' } };
const POR_ID = Object.fromEntries(Object.values(LOJAS).map((l) => [l.id, l.nome]));
const VALE_MS = 5 * 60e3;

const utc = (s) => new Date(/(Z|[+-]\d\d:?\d\d)$/i.test(String(s)) ? s : `${s}Z`);
const brasilia = (d) => new Date(new Date(d).getTime() - 3 * 3600e3).toISOString();
const reais = (n) => Number(n).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }).replace(/\u00a0/g, ' ');
const semAcento = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const nomeMaquina = (n) => { const c = String(n || '').toUpperCase().replace(/\b0+(\d)/g, '$1').trim(); return c.charAt(0) + c.slice(1).toLowerCase(); };

const FERRAMENTAS = [
  { name: 'producao', description: 'Produção das lojas num período: faturamento, vendas, ciclos de lavagem e secagem, valor médio por venda, formas de pagamento, horários e máquinas, por loja e por dia. Os números já vêm calculados: use-os como estão. Para comparar dois períodos, preencha comparar_inicio e comparar_fim.',
    input_schema: { type: 'object', properties: {
      inicio: { type: 'string', description: 'Primeiro dia, AAAA-MM-DD (Brasília)' }, fim: { type: 'string', description: 'Último dia, AAAA-MM-DD, incluído' },
      loja: { type: 'string', enum: Object.keys(LOJAS), description: 'Vazio = as três' },
      ate_hora: { type: 'string', description: 'HH:MM. Conta cada dia só até essa hora. Use ao comparar hoje (dia incompleto) com outro dia.' },
      comparar_inicio: { type: 'string' }, comparar_fim: { type: 'string' } }, required: ['inicio', 'fim'] } },
  { name: 'situacao_lojas', description: 'Como as três lojas estão agora: totem conectado ou não, máquinas livres, em uso (com previsão de término), sem sinal e em manutenção.', input_schema: { type: 'object', properties: {} } },
  { name: 'constituicao', description: 'Base de conhecimento da Bubble Box: preços, planos, horários, Wi-Fi, pagamento, cupons, ciclos, estrutura, endereços e dúvidas frequentes.', input_schema: { type: 'object', properties: {} } },
  { name: 'pedir_ordem', description: 'Registra uma ou mais ordens para as lojas. Não executa: o sistema confere a loja e pede a confirmação da pessoa. Use só quando a mensagem atual mandar fechar ou reiniciar.',
    input_schema: { type: 'object', properties: { ordens: { type: 'array', minItems: 1, items: { type: 'object', properties: {
      acao: { type: 'string', enum: ['fechar', 'reiniciar'] }, loja: { type: 'string', enum: Object.keys(LOJAS) },
      aparelho: { type: 'string', enum: ['totem', 'lavadora-2', 'lavadora-3'], description: 'Só para reiniciar' } }, required: ['acao', 'loja'] } } }, required: ['ordens'] } },
];

function instrucoes(nome, agora) {
  const b = brasilia(agora);
  const dia = new Date(b).toLocaleDateString('pt-BR', { timeZone: 'UTC', weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric' });
  return `Você é o Super Bubble, assistente da Bubble Box Sorocaba, falando no WhatsApp com ${nome}, que é da administração da empresa (não é cliente). Agora são ${b.slice(11, 16)} de ${dia}, ${b.slice(0, 10)} (Brasília).

Lojas: Centro (R. da Penha), Jardim Simus e Vila Olímpia (também chamada de Itavuvu).

O que você faz:
- Responde o que um cliente perguntaria (preços, planos, horários, cupons, máquinas livres): consulte constituicao ou situacao_lojas.
- Responde sobre a produção (faturamento, vendas, ciclos, horários, máquinas, comparações): consulte producao. "Hoje" ainda está em andamento: diga até que horas vai a conta, e ao comparar com outro dia use ate_hora com a hora de agora. "Esta semana" começa na segunda-feira.
- Encaminha ordens com pedir_ordem: fechar uma loja (ou as três, se disser "feche tudo"), reiniciar o totem ou as lavadoras 2 e 3. Só o Centro tem interruptor para reiniciar; "reinicie o totem" ou "reinicie a lavadora 2" sem dizer a loja é sempre do Centro: encaminhe direto, a confirmação já mostra a loja. Se não der para saber qual loja ou aparelho, pergunte.

Regras:
- Você nunca executa uma ordem e nunca diz que executou, fechou ou reiniciou: quem confirma e informa é o sistema. Uma ordem antiga do histórico já foi tratada; só chame pedir_ordem pelo que a mensagem atual pede. Pergunta ("o Centro já fechou?", "dá para fechar?") não é ordem.
- Abrir loja, luzes, ar, TV, ligar ou desligar totem não são feitos por aqui: indique o painel. Publicar resposta de avaliação do Google só acontece pelo número dela.
- Nunca invente número nem informação. Se a ferramenta falhar, diga que não conseguiu consultar.
- Não passe nome, telefone ou dado de cliente.
- Responda curto e direto, em português, no tom de quem trabalha junto: sem "Bubble Lover", sem se apresentar, sem oferecer cupom. Comece pela resposta. Valores em R$. Negrito com um asterisco (*assim*), listas com hífen, sem tabelas.`;
}

/** `ia({ system, messages, tools })` devolve a resposta do Claude; `historico`/`anotar` são a memória da conversa. */
function criarEquipe({ vmlavKey, painelUrl, painelToken, manutencao = [2502], ia, constituicao, avisarOutros = async () => {}, anotarErro = () => {}, log = console, buscar = (...a) => fetch(...a), agora = () => new Date() }) {
  const pendentes = new Map(); // telefone -> { ordens, em, avisoDepois }

  async function vmlav(caminho) {
    const r = await buscar(`${VMLAV_API}/${caminho}`, { headers: { 'x-api-key': vmlavKey }, signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(`VMLav respondeu ${r.status}`);
    return (await r.json()) || [];
  }

  async function painel(metodo, rota, corpo) {
    const url = new URL(`loja/${rota}`, painelUrl);
    const texto = corpo ? JSON.stringify(corpo) : '';
    const hora = String(Date.now());
    const nonce = crypto.randomBytes(16).toString('hex');
    const assinatura = crypto.createHmac('sha256', painelToken).update(`${metodo}\n${url.pathname}\n${hora}\n${nonce}\n${texto}`).digest('hex');
    const r = await buscar(url, { method: metodo, headers: { 'Content-Type': 'application/json', 'x-equipe-hora': hora, 'x-equipe-nonce': nonce, 'x-equipe-assinatura': assinatura },
      ...(texto ? { body: texto } : {}), signal: AbortSignal.timeout(metodo === 'GET' ? 40000 : 150000) });
    const d = await r.json().catch(() => ({}));
    // 4xx: o painel recusou antes de agir. 5xx ou sem resposta: não dá para saber.
    if (!r.ok) throw Object.assign(new Error(d.erro || `painel respondeu ${r.status}`), { recusou: r.status < 500 });
    return d;
  }

  // ---------- produção (mesmas regras do painel: vale sem dinheiro conta ciclo, mas não faturamento) ----------
  const ehDia = (d) => /^\d{4}-\d\d-\d\d$/.test(d || '') && !Number.isNaN(Date.parse(d));
  async function lerVendas(inicio, fim) {
    const de = `${inicio}T03:00:00Z`;
    const ate = new Date(Date.parse(`${fim}T03:00:00Z`) + 864e5 - 1000).toISOString().slice(0, 19) + 'Z';
    const todas = new Map();
    for (let pagina = 0; ; pagina++) {
      const d = await vmlav(`vendas?pagina=${pagina}&quantidade=1000&somenteSucesso=true&dataInicio=${encodeURIComponent(de)}&dataTermino=${encodeURIComponent(ate)}`);
      for (const v of d) todas.set(v.idVenda, v);
      if (d.length < 1000) break;
      if (pagina >= 60) throw new Error('período grande demais');
    }
    return [...todas.values()].filter((v) => POR_ID[v.idLavanderia]).map((v) => ({ ...v, hora: brasilia(utc(v.data)), pago: v.creditoReal === false ? 0 : Number(v.valor) || 0 }));
  }
  const ehSecagem = (v) => ((v.pedido && v.pedido.itens) || []).some((i) => String(i.tipoServico).toUpperCase() === 'SECAGEM');
  function contar(vs) {
    const soma = vs.reduce((a, v) => a + v.pago, 0);
    const pagas = vs.filter((v) => v.pago > 0).length;
    const ciclos = (l) => l.reduce((a, v) => a + (v.ciclos || 1), 0);
    return { faturamento: reais(soma), vendas: vs.length, ciclos: ciclos(vs), ciclos_lavagem: ciclos(vs.filter((v) => !ehSecagem(v))), ciclos_secagem: ciclos(vs.filter(ehSecagem)), valor_medio_por_venda: reais(pagas ? soma / pagas : 0), soma };
  }
  const limpo = ({ soma, ...x }) => x;
  const agrupar = (vs, por) => { const g = {}; for (const v of vs) for (const k of [].concat(por(v))) (g[k] = g[k] || []).push(v); return g; };

  async function periodo(inicio, fim, loja, ateHora) {
    if (!ehDia(inicio) || !ehDia(fim) || inicio > fim) throw new Error('datas inválidas');
    const dias = Math.round((Date.parse(fim) - Date.parse(inicio)) / 864e5) + 1;
    if (dias > 400) throw new Error('período maior que 400 dias');
    const vs = (await lerVendas(inicio, fim)).filter((v) => (!loja || v.idLavanderia === LOJAS[loja].id) && (!ateHora || v.hora.slice(11, 16) <= ateHora));
    const total = contar(vs);
    const hoje = brasilia(agora()).slice(0, 10);
    const corridos = fim > hoje ? Math.max(0, Math.round((Date.parse(hoje) - Date.parse(inicio)) / 864e5) + 1) : dias;
    const porChave = dias > 62 ? (v) => v.hora.slice(0, 7) : (v) => v.hora.slice(0, 10);
    const mapa = (g, f) => Object.fromEntries(Object.entries(g).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, f(x)]));
    const curto = (x) => { const c = contar(x); return `${c.faturamento}, ${c.vendas} vendas, ${c.ciclos} ciclos`; };
    return { vs, total, saida: {
      periodo: `${inicio} a ${fim}${ateHora ? `, cada dia até ${ateHora}` : ''}`, inclui_hoje_ate_agora: fim >= hoje && inicio <= hoje, total: limpo(total),
      faturamento_medio_por_dia: corridos ? reais(total.soma / corridos) : null, dias_contados: corridos,
      por_loja: mapa(agrupar(vs, (v) => POR_ID[v.idLavanderia]), (x) => limpo(contar(x))),
      [dias > 62 ? 'por_mes' : 'por_dia']: mapa(agrupar(vs, porChave), curto),
      por_hora_da_compra: mapa(agrupar(vs, (v) => `${v.hora.slice(11, 13)}h`), (x) => x.length),
      por_pagamento: mapa(agrupar(vs, (v) => v.tipoPagamento || 'outro'), curto),
      usos_por_maquina: mapa(agrupar(vs.flatMap((v) => ((v.pedido && v.pedido.itens) || []).map((i) => ({ n: `${POR_ID[v.idLavanderia]}: ${nomeMaquina(i.maquina)}` }))), (x) => x.n), (x) => x.length),
    } };
  }
  async function producao(a) {
    const loja = LOJAS[a.loja] ? a.loja : null;
    const hora = /^\d\d:\d\d$/.test(a.ate_hora || '') ? a.ate_hora : null;
    const p = await periodo(a.inicio, a.fim, loja, hora);
    if (!a.comparar_inicio || !a.comparar_fim) return p.saida;
    const q = await periodo(a.comparar_inicio, a.comparar_fim, loja, hora);
    const var_ = (x, y) => (y ? `${x >= y ? '+' : ''}${(((x - y) / y) * 100).toFixed(1).replace('.', ',')}%` : 'sem base');
    return { ...p.saida, comparado_com: { periodo: q.saida.periodo, total: q.saida.total, por_loja: q.saida.por_loja, faturamento_medio_por_dia: q.saida.faturamento_medio_por_dia },
      variacao: { faturamento: var_(p.total.soma, q.total.soma), vendas: var_(p.total.vendas, q.total.vendas), ciclos: var_(p.total.ciclos, q.total.ciclos) } };
  }

  // ---------- situação ----------
  const previsao = (m) => (m.fimPrevisto ? (m.fimPrevisto > +agora() ? `termina por volta das ${brasilia(m.fimPrevisto).slice(11, 16)}` : 'deve estar terminando') : m.situacao === 'funcionando agora' ? 'sem previsão de término' : m.situacao);
  async function situacao() {
    const [pdvs, maquinas, ...chec] = await Promise.all([vmlav('pdvs?pagina=0&quantidade=100'), vmlav('maquinas?pagina=0&quantidade=1000'),
      ...Object.keys(LOJAS).map((k) => painel('GET', `${k}/checagem`).catch(() => null))]);
    return Object.entries(LOJAS).map(([k, l], i) => {
      const ms = maquinas.filter((m) => m.idLavanderia === l.id && m.estadoCadastro !== false);
      const de = (f) => ms.filter((m) => !manutencao.includes(m.id) && f(m.estado)).map((m) => nomeMaquina(m.nome));
      const t = pdvs.find((p) => p.ativo && p.idLavanderia === l.id);
      const uso = de((e) => e === 'situacaoMaquina.ocupado');
      return { loja: l.nome, totem: !t ? 'sem informação' : t.estado === 'Em operação' ? 'conectado' : 'desconectado',
        livres: de((e) => e === 'situacaoMaquina.operacional'),
        em_uso: chec[i] ? chec[i].emUso.filter((m) => m.situacao === 'funcionando agora').map((m) => `${nomeMaquina(m.nome)} (${previsao(m)})`) : uso,
        sem_sinal: de((e) => !['situacaoMaquina.ocupado', 'situacaoMaquina.operacional'].includes(e)),
        em_manutencao: ms.filter((m) => manutencao.includes(m.id)).map((m) => nomeMaquina(m.nome)) };
    });
  }

  // ---------- ordens ----------
  const oQue = (o) => (o.acao === 'fechar' ? `fechar ${LOJAS[o.loja].nome}` : `reiniciar ${o.aparelho === 'totem' ? 'o totem' : `a ${o.aparelho.replace('-', ' ')}`} (${LOJAS[o.loja].nome})`);
  const ocupa = (c, o) => (o.aparelho === 'totem' ? [] : c.emUso.filter((m) => o.acao === 'fechar' || nomeMaquina(m.nome).toLowerCase() === o.aparelho.replace('-', ' ')));

  async function examinar(o) {
    const c = await painel('GET', `${o.loja}/checagem`);
    if (o.acao === 'reiniciar' && !c.tomadas.some((t) => t.apelido === o.aparelho)) return { impossivel: `${LOJAS[o.loja].nome}: não há interruptor para ${oQue(o).replace(/ \(.*/, '')} à distância.` };
    const uso = ocupa(c, o);
    const l = [`*${oQue(o).replace(/^./, (x) => x.toUpperCase())}*`];
    if (o.acao === 'fechar') l.push(`Vou: ${c.vaiFazer.fechar.join(', ').toLowerCase()}.`);
    if (uso.length) l.push(`⚠️ Pode ter cliente: ${uso.map((m) => `${nomeMaquina(m.nome)} (${previsao(m)})`).join(', ')}.`);
    else if (o.aparelho === 'totem') l.push('Se alguém estiver pagando, a compra é interrompida.');
    else if (c.erroVmlav) l.push('⚠️ Não consegui ver as máquinas agora.');
    else if (c.monitorRecente) l.push('Nenhuma máquina funcionando, mas não sei se alguma parou nos últimos 5 min.');
    else l.push('✅ Nenhuma máquina em uso.');
    return { texto: l.join('\n'), uso: uso.map((m) => m.nome), cego: !!c.erroVmlav };
  }

  /** Monta a confirmação. Devolve o texto que a pessoa recebe. */
  async function pedirOrdem(pessoa, brutas) {
    pendentes.delete(pessoa.telefone);
    const vistas = new Set();
    const ordens = (Array.isArray(brutas) ? brutas : []).filter((o) => o && LOJAS[o.loja] && (o.acao === 'fechar' || (o.acao === 'reiniciar' && /^(totem|lavadora-[23])$/.test(o.aparelho || ''))))
      .map(({ acao, loja, aparelho }) => (acao === 'fechar' ? { acao, loja } : { acao, loja, aparelho }))
      .filter((o) => { const k = JSON.stringify(o); return !vistas.has(k) && vistas.add(k); });
    if (!ordens.length) return 'Não entendi qual loja ou aparelho. Me diga, por exemplo: *feche o Centro* ou *reinicie o totem do Centro*.';
    const partes = [];
    const boas = [];
    for (const o of ordens) {
      try {
        const e = await examinar(o);
        if (e.impossivel) partes.push(e.impossivel); else { partes.push(e.texto); boas.push({ ...o, uso: e.uso, cego: e.cego }); }
      } catch (err) {
        log.error('⚠️  Equipe (checagem):', err.message); anotarErro('equipe checagem', err);
        partes.push(`Não consegui falar com o painel para ${oQue(o)}. Não fiz nada; tente de novo ou use o painel.`);
      }
    }
    if (!boas.length) return partes.join('\n\n');
    pendentes.set(pessoa.telefone, { ordens: boas, em: +agora(), avisoDepois: false });
    return `${partes.join('\n\n')}\n\nOlhe na câmera se não há ninguém e responda *confirmo* em até 5 min. Para desistir, responda *não*.`;
  }

  // Só palavras de confirmação e nada mais: "confirmo, mas espera" ou "feche o Simus" não confirmam.
  const AFIRMA = new Set(['confirmo', 'confirmado', 'confirma', 'confirmar', 'sim', 'ok', 'pode', 'isso']);
  const ACOMPANHA = new Set([...AFIRMA, 'fechar', 'reiniciar', 'ja', 'olhei', 'conferi', 'vi', 'na', 'camera', 'ninguem', 'tem', 'nao', 'mandar', 'seguir', 'certo']);
  function leitura(texto) {
    const p = semAcento(texto).match(/[a-z0-9]+/g) || [];
    if (p.length && p.every((x) => ['nao', 'cancela', 'cancelar', 'cancele', 'desisto', 'deixa', 'para', 'pare', 'parar', 'espera', 'espere'].includes(x))) return 'nao';
    const semNinguem = p.filter((x, i) => !(x === 'nao' && p[i + 1] === 'tem' && p[i + 2] === 'ninguem')); // "não tem ninguém, confirmo"
    if (!p.length || semNinguem.includes('nao') || !p.every((x) => ACOMPANHA.has(x)) || !p.some((x) => AFIRMA.has(x))) return 'outro';
    return p.some((x) => x.startsWith('confirm')) ? 'confirmo' : 'sim';
  }

  /** A mensagem responde a uma ordem esperando? Devolve { respostas, executar? } ou null. */
  function confirmar(pessoa, texto) {
    const pend = pendentes.get(pessoa.telefone);
    if (!pend) return null;
    const l = leitura(texto);
    const venceu = agora() - pend.em > VALE_MS;
    if (l === 'outro') { pendentes.delete(pessoa.telefone); return null; } // mudou de assunto: a ordem cai
    if (l === 'nao') { pendentes.delete(pessoa.telefone); return { resposta: 'Certo, não fiz nada.' }; }
    if (venceu) { pendentes.delete(pessoa.telefone); return { resposta: 'Essa confirmação passou de 5 min, então não fiz nada. Se ainda quiser, mande a ordem de novo.' }; }
    // Chegou outro aviso no meio: um "ok" pode ser para ele
    if (l === 'sim' && pend.avisoDepois) return { resposta: `Só para ter certeza: é para ${pend.ordens.map(oQue).join(' e ')}? Responda *confirmo*.` };
    pendentes.delete(pessoa.telefone);
    return { resposta: `⏳ Certo, vou ${pend.ordens.map(oQue).join(' e ')}. Já te digo como foi.`, executar: () => executar(pessoa, pend.ordens) };
  }

  async function executar(pessoa, ordens) {
    const linhas = await Promise.all(ordens.map(async (o) => {
      const cap = oQue(o).replace(/^./, (x) => x.toUpperCase());
      try {
        // Cliente novo entre a pergunta e a confirmação: não age
        const agoraEmUso = await examinar(o);
        const novas = (agoraEmUso.uso || []).filter((n) => !o.uso.includes(n));
        if (novas.length || (agoraEmUso.cego && !o.cego)) {
          return { texto: `✋ *${cap}*: não fiz. ${novas.length ? `${novas.map(nomeMaquina).join(', ')} entrou em uso depois que te perguntei` : 'Agora não consigo ver as máquinas'}. Confira na câmera e mande a ordem de novo se quiser.` };
        }
      } catch (err) {
        anotarErro('equipe checagem', err);
        return { texto: `✋ *${cap}*: não fiz, porque o painel não respondeu à conferência. Tente de novo ou use o painel.` };
      }
      try {
        const r = await painel('POST', `${o.loja}/${o.acao === 'fechar' ? 'fechar' : `reiniciar/${o.aparelho}`}`, { quem: pessoa.nome });
        const falhas = r.resultados.filter((x) => !x.ok);
        const fim = o.acao === 'fechar' ? 'O portão não avisa se fechou de verdade: *confira na câmera*.' : o.aparelho === 'totem' ? 'O totem leva alguns minutos para abrir o sistema.' : '';
        return { feito: true, curto: `${cap}${falhas.length ? ' (com falha)' : ''}`,
          texto: `${falhas.length ? '🚨' : '✅'} *${cap}*: ${falhas.length ? `falhou em: ${falhas.map((x) => x.nome.toLowerCase()).join(', ')}. O resto foi enviado.` : 'comando enviado.'} ${fim}`.trim() };
      } catch (err) {
        log.error('⚠️  Equipe (ordem):', err.message); anotarErro('equipe ordem', err);
        return { texto: err.recusou ? `✋ *${cap}*: o painel recusou (${err.message}). Não fiz nada.`
          : `🚨 *${cap}*: o painel não respondeu e *não sei se o comando saiu*. Confira na câmera antes de mandar de novo.` };
      }
    }));
    const feitos = linhas.filter((x) => x.feito).map((x) => x.curto);
    if (feitos.length) await avisarOutros(pessoa, `ℹ️ *${pessoa.nome}* mandou pelo WhatsApp: ${feitos.join(', ')}.`).catch((err) => anotarErro('equipe', err));
    return linhas.map((x) => x.texto).join('\n\n');
  }

  // ---------- conversa ----------
  async function ferramenta(nome, args) {
    try {
      if (nome === 'constituicao') return constituicao();
      if (nome === 'producao') return JSON.stringify(await producao(args));
      if (nome === 'situacao_lojas') return JSON.stringify(await situacao());
    } catch (err) {
      log.error(`⚠️  Equipe (${nome}):`, err.message); anotarErro(`equipe ${nome}`, err);
      return JSON.stringify({ erro: `não consegui consultar agora: ${err.message}` });
    }
    return JSON.stringify({ erro: 'ferramenta desconhecida' });
  }

  /** `historico`: falas anteriores [{ role, content }], já terminando na mensagem atual. */
  async function conversar(pessoa, historico) {
    const messages = [...historico];
    for (let i = 0; i < 6; i++) {
      const r = await ia({ system: instrucoes(pessoa.nome, agora()), messages, tools: FERRAMENTAS });
      if (r.stop_reason !== 'tool_use') {
        const t = r.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
        return t && r.stop_reason !== 'refusal' ? t : 'Não consegui responder agora. Pode repetir?';
      }
      const usos = r.content.filter((b) => b.type === 'tool_use');
      const ordem = usos.filter((b) => b.name === 'pedir_ordem');
      // Ordem: a resposta é o texto deste código, nunca o da IA
      if (ordem.length) return pedirOrdem(pessoa, ordem.flatMap((b) => (b.input && b.input.ordens) || []));
      messages.push({ role: 'assistant', content: r.content });
      messages.push({ role: 'user', content: await Promise.all(usos.map(async (b) => ({ type: 'tool_result', tool_use_id: b.id, content: await ferramenta(b.name, b.input || {}) }))) });
    }
    return 'Não consegui fechar essa resposta. Pode perguntar de um jeito mais direto?';
  }

  return { conversar, confirmar, producao, situacao, lerVendas, chegouAviso: () => { for (const p of pendentes.values()) p.avisoDepois = true; } };
}

module.exports = { criarEquipe, FERRAMENTAS };
