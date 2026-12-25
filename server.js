require('dotenv').config();
const express = require('express');
const path = require('path');
const fs = require('fs');
const Anthropic = require('@anthropic-ai/sdk').default;
const { createClient } = require('@supabase/supabase-js');

// ==========================================
// CONFIGURAÇÃO
// ==========================================

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;

// O Claude pela API da Anthropic (a mesma chave do Marcos e da Bruna, em ANTHROPIC_API_KEY).
// Até 12/2026 ia pelo OpenRouter; o AI_MODEL antigo (formato do OpenRouter) não é mais lido.
const claude = new Anthropic();
const AI_MODEL = process.env.MODELO_AGENTE || 'claude-sonnet-5-5';
// Esforço do raciocínio (low | medium | high): no "low" ele retomou sozinho um assunto de 15 dias
// antes e transferiu sem motivo (caso Katia, 09/12/2026); "medium", como o Degas e o Marcos
const ESFORCO = process.env.ESFORCO_AGENTE || 'medium';

// Uma chamada ao Claude. Recusa por segurança: a própria API tenta de novo num modelo reserva.
function perguntarClaude({ system, messages, tools, maxTokens }) {
  return claude.beta.messages.create({
    model: AI_MODEL,
    max_tokens: maxTokens, // inclui o raciocínio
    output_config: { effort: ESFORCO },
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    system,
    messages,
    ...(tools ? { tools } : {}),
  });
}
const textoDa = (r) => r.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
const VERSAO = '2026-12-25-simus-fechada';

// Últimos erros (aparecem no /health) — pra investigar falha que só acontece no servidor
const ultimosErros = [];
function anotarErro(onde, err) {
  ultimosErros.unshift({ quando: new Date().toISOString(), onde, erro: String((err && err.message) || err).slice(0, 200) });
  ultimosErros.length = Math.min(ultimosErros.length, 10);
}

// Supabase (memória)
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

// ==========================================
// CARREGAR SKILLS (prompt e base de conhecimento)
// ==========================================

function loadSkill(filename) {
  const filepath = path.join(__dirname, 'skills', filename);
  try {
    return fs.readFileSync(filepath, 'utf-8');
  } catch (err) {
    console.error(`⚠️  Não consegui ler ${filename}:`, err.message);
    return '';
  }
}

// O prompt é relido a cada mensagem — edite, salve, e o efeito aparece na próxima resposta
function getSystemPrompt(conversation) {
  // Data de hoje no horário de Brasília — o agente precisa dela pra promoções com prazo
  const fmt = (d) => d.toLocaleDateString('pt-BR', {
    timeZone: 'America/Sao_Paulo', weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric',
  });
  const agora = new Date();
  const hoje = fmt(agora);
  const amanha = fmt(new Date(agora.getTime() + 24 * 3600e3));

  // Origem do lead (pedido do Rafael em 28/11): o código diz se já sabemos de onde o cliente
  // veio, pra ele perguntar logo depois do preço — e nunca perguntar duas vezes.
  const origem = conversation && conversation.origem_lead;
  const blocoOrigem = origem
    ? `Este cliente JÁ contou como conheceu a Bubble Box (${origem}). Não pergunte de novo.`
    : `Ainda NÃO sabemos como este cliente conheceu a Bubble Box. Na resposta em que você passar o preço (ou explicar como funciona), termine com a pergunta "Ah, e me conta: como você conheceu a Bubble Box? 💙" — na mesma mensagem, depois do preço. Quando ele responder, registre com registrar_origem_lead e, na mesma resposta, dê o cupom de primeiro uso que corresponde à origem (veja "Cupom de primeiro uso"). Se for problema com máquina, nota fiscal ou reclamação, não pergunte.`;

  return `${loadSkill('prompt-agente.md')}\n\n## DATA DE HOJE\n\nHoje é ${hoje} (horário de Brasília). Amanhã será ${amanha}. Use estas datas para saber quais preços e promoções da constituição valem agora — e só diga "hoje" ou "amanhã" se a data bater exatamente.\n\n## ORIGEM DO CLIENTE\n\n${blocoOrigem}`;
}

// Data de hoje em Brasília no formato AAAA-MM-DD
function hojeBrasilia() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
}

// Mantém só o bloco da Black Friday que vale hoje (antes / durante / depois) — assim o agente
// nunca vê os códigos dos cupons fora do período, mesmo que o cliente insista.
const BLACKFRIDAY = { inicio: '2026-11-23', fim: '2026-11-29' };

function getConstituicao() {
  const hoje = hojeBrasilia();
  const fase = hoje < BLACKFRIDAY.inicio ? 'ANTES' : hoje > BLACKFRIDAY.fim ? 'DEPOIS' : 'CUPONS';
  return loadSkill('constituicao.md').replace(
    /<!-- BLACKFRIDAY-(CUPONS|ANTES|DEPOIS)-INICIO -->([\s\S]*?)<!-- BLACKFRIDAY-\1-FIM -->\n?/g,
    (_, bloco, conteudo) => {
      if (bloco !== fase) return '';
      if (fase !== 'CUPONS') return conteudo.trim() + '\n';
      // Dias até o fim, calculados aqui — o modelo errava a conta ("até amanhã" num dia 27)
      const dias = Math.round((Date.parse(BLACKFRIDAY.fim) - Date.parse(hoje)) / 864e5);
      const quando = dias === 0 ? 'HOJE é o último dia da promoção (29/11).'
        : dias === 1 ? 'A promoção termina AMANHÃ, domingo 29/11.'
        : `A promoção termina em ${dias} dias, no domingo 29/11 (não diga "amanhã").`;
      return conteudo.trim() + '\n\n' + quando + '\n';
    }
  );
}

// ==========================================
// VMLAV — Mapa de unidades
// ==========================================

const VMLAV_API = 'https://apps.vmhub.vmtecnologia.io/vmlav/api/externa/v1';
const VMLAV_KEY = process.env.VMLAV_API_KEY;

// IDs reais das lavanderias no VMLav
const UNIDADES = {
  '1': { id: 448, nome: 'Centro — R. da Penha' },
  '2': { id: 1761, nome: 'Simus — Av. Américo Figueiredo' },
  '3': { id: 2739, nome: 'Vila Olímpia — Av. Itavuvu' },
};

// Unidade fechada temporariamente: o agente NÃO recebe o status das máquinas dela (estão ligadas,
// aparecem "livres" e ele mandaria o cliente ir lá). Para fechar, inclua a linha da unidade, ex.:
//   '3': 'UNIDADE FECHADA TEMPORARIAMENTE (motivo...). NÃO diga que há máquina livre. Indique o Jardim Simus ou o Centro.',
// Para reabrir, apague a linha. (Vila Olímpia reaberta após a porta de rolo travada de 26/11/2026.)
const UNIDADES_FECHADAS = {
  '2': 'UNIDADE FECHADA TEMPORARIAMENTE (problemas técnicos, desde 25/12/2026; sem data de reabertura). NÃO diga que há máquina livre nem convide o cliente a ir lá. Indique o Centro ou a Vila Olímpia.',
};

// Aliases para o modelo encontrar a unidade pelo nome
const ALIASES = {
  centro: '1', penha: '1',
  simus: '2', 'jardim simus': '2', americo: '2', 'américo': '2',
  'vila olimpia': '3', 'vila olímpia': '3', itavuvu: '3', olimpia: '3',
};

function resolveUnidade(input) {
  if (!input) return null;
  const clean = input.toString().trim().toLowerCase();
  if (UNIDADES[clean]) return clean;
  if (ALIASES[clean]) return ALIASES[clean];
  // Busca parcial
  for (const [alias, num] of Object.entries(ALIASES)) {
    if (clean.includes(alias) || alias.includes(clean)) return num;
  }
  return null;
}

// Traduz o estado da API para linguagem humana
function traduzirEstado(estado) {
  if (!estado) return 'desconhecido';
  if (estado.includes('operacional')) return 'livre';
  if (estado.includes('ocupado')) return 'ocupada';
  if (estado.includes('manutencao') || estado.includes('manutenção')) return 'em manutenção';
  return estado.replace('situacaoMaquina.', '');
}

// Consulta real à API do VMLav
async function consultarVMLav(unidadeInput) {
  try {
    const res = await fetch(`${VMLAV_API}/maquinas?pagina=0&quantidade=100&estadoCadastro=true`, {
      headers: { 'x-api-key': VMLAV_KEY },
    });
    if (!res.ok) throw new Error(`API VMLav retornou ${res.status}`);
    const data = await res.json();
    const maquinas = Array.isArray(data) ? data : data.value || data;

    // Filtrar por unidade se especificada
    const unidadeNum = resolveUnidade(unidadeInput);
    const unidadesParaFiltrar = unidadeNum
      ? [UNIDADES[unidadeNum]]
      : Object.values(UNIDADES);

    const resultado = unidadesParaFiltrar.map((u) => {
      const fechada = Object.entries(UNIDADES_FECHADAS).find(([num]) => UNIDADES[num] === u);
      if (fechada) return { unidade: u.nome, situacao: fechada[1] };
      const maqsUnidade = maquinas.filter((m) => m.idLavanderia === u.id);
      const lavadoras = maqsUnidade.filter((m) => m.tipo === 'LAVAGEM');
      const secadoras = maqsUnidade.filter((m) => m.tipo === 'SECAGEM');

      return {
        unidade: u.nome,
        lavadoras: {
          total: lavadoras.length,
          livres: lavadoras.filter((m) => traduzirEstado(m.estado) === 'livre').length,
          ocupadas: lavadoras.filter((m) => traduzirEstado(m.estado) === 'ocupada').length,
          detalhe: lavadoras.map((m) => ({ nome: m.nome, status: traduzirEstado(m.estado) })),
        },
        secadoras: {
          total: secadoras.length,
          livres: secadoras.filter((m) => traduzirEstado(m.estado) === 'livre').length,
          ocupadas: secadoras.filter((m) => traduzirEstado(m.estado) === 'ocupada').length,
          detalhe: secadoras.map((m) => ({ nome: m.nome, status: traduzirEstado(m.estado) })),
        },
      };
    });

    return JSON.stringify(resultado, null, 2);
  } catch (err) {
    console.error('❌ Erro ao consultar VMLav:', err.message);
    return JSON.stringify({ erro: 'Não consegui consultar o status das máquinas agora. Peça ao cliente para tentar novamente em instantes.' });
  }
}

// ==========================================
// TRANSBORDO — transferir para humano
// ==========================================

async function gerarResumoConversa(mensagens) {
  try {
    const historicoTexto = mensagens
      .map((m) => `${{ user: 'Cliente', humano: 'Rafael' }[m.role] || 'Super Bubble'}: ${m.content}`)
      .join('\n');

    const response = await perguntarClaude({
      system: 'Você é um assistente interno. Gere um resumo executivo de 2-3 linhas da conversa abaixo, focando no que o cliente precisa e qual o motivo da transferência. Seja direto e objetivo. Não use emojis.',
      messages: [{ role: 'user', content: historicoTexto || '(conversa vazia)' }],
      maxTokens: 2000,
    });

    return (response.stop_reason !== 'refusal' && textoDa(response)) || 'Resumo indisponível.';
  } catch (err) {
    console.error('⚠️  Erro ao gerar resumo:', err.message);
    return 'Não foi possível gerar o resumo da conversa.';
  }
}

async function notificarRafael(clientId, resumo, motivo) {
  const mensagem = `🚨 *Transferência de atendimento*\n\n` +
    `📱 Cliente: ${clientId}\n` +
    `📋 Motivo: ${motivo}\n\n` +
    `💬 *Resumo da conversa:*\n${resumo}`;

  // Se o WhatsApp estiver configurado, envia para todos que recebem avisos
  if (PAINEL_URL || process.env.WAHA_API_URL) {
    try {
      await avisarEquipe(mensagem, 'transferência');
    } catch (err) {
      console.error('⚠️  Erro ao enviar notificação WhatsApp:', err.message);
    }
  } else {
    // Log local enquanto o WAHA não estiver deployado
    console.log('');
    console.log('📲 ===== NOTIFICAÇÃO PARA O RAFAEL =====');
    console.log(mensagem);
    console.log('=========================================');
    console.log('');
  }
}

async function transferirParaHumano(conversationId, clientId, motivo) {
  try {
    // 1. Mudar status da conversa para 'humano'
    await supabase
      .from('conversas')
      .update({ status: 'humano', updated_at: new Date().toISOString() })
      .eq('id', conversationId);

    // 1b. Avisar o painel: a conversa vai pra equipe (e a despedida do agente ainda pode sair)
    transferidasAgora.add(clientId);
    await painelControle(clientId, 'humano', motivo);

    // 2. Carregar histórico e gerar resumo
    const mensagens = await loadMessages(conversationId, 20);
    const resumo = await gerarResumoConversa(mensagens);

    // 3. Notificar o Rafael
    await notificarRafael(clientId, resumo, motivo);

    return JSON.stringify({
      sucesso: true,
      mensagem: 'Atendimento transferido. O Rafael foi notificado com o resumo da conversa.',
    });
  } catch (err) {
    console.error('❌ Erro ao transferir:', err.message);
    return JSON.stringify({
      sucesso: false,
      mensagem: 'Houve um erro ao transferir. Peça desculpas e diga que vai tentar novamente em instantes.',
    });
  }
}

// ==========================================
// ORIGEM DO LEAD — de onde o cliente veio
// ==========================================

async function registrarOrigemLead(conversationId, origem, detalhe) {
  try {
    // Não sobrescreve se essa conversa já tiver origem registrada
    const { data: atual } = await supabase
      .from('conversas')
      .select('origem_lead')
      .eq('id', conversationId)
      .single();

    if (atual && atual.origem_lead) {
      return JSON.stringify({ sucesso: true, mensagem: 'Origem já estava registrada, mantendo o valor original.' });
    }

    const { error } = await supabase
      .from('conversas')
      .update({
        origem_lead: origem,
        origem_lead_detalhe: detalhe,
        origem_lead_capturada_em: new Date().toISOString(),
      })
      .eq('id', conversationId);

    if (error) throw error;

    return JSON.stringify({ sucesso: true, mensagem: 'Origem do lead registrada.' });
  } catch (err) {
    console.error('❌ Erro ao registrar origem do lead:', err.message);
    return JSON.stringify({ sucesso: false, mensagem: 'Não consegui registrar agora, mas pode seguir a conversa normalmente.' });
  }
}

// ==========================================
// FERRAMENTAS (function calling)
// ==========================================

const tools = [
  {
    type: 'function',
    function: {
      name: 'constituicao',
      description: 'Consulta a base de conhecimento da Bubble Box Sorocaba: dados da empresa, serviços, preços por unidade, planos de mensalidade, horários, Wi-Fi, formas de pagamento, cupons de desconto, ciclos de lavagem, capacidade das máquinas, estrutura das unidades (ar-condicionado, TV, banco, mesas, estacionamento), itens proibidos, endereços das unidades e dúvidas frequentes.',
      parameters: {
        type: 'object',
        properties: {
          consulta: {
            type: 'string',
            description: 'O que o agente quer saber (ex: "preços da unidade 2", "horário de funcionamento", "planos de mensalidade")',
          },
        },
        required: ['consulta'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'vmlav_status',
      description: 'Consulta o status das máquinas de lavar e secar em tempo real em cada unidade da Bubble Box. Retorna quantas máquinas estão livres/ocupadas. SEMPRE use esta ferramenta quando o cliente perguntar sobre disponibilidade de máquinas.',
      parameters: {
        type: 'object',
        properties: {
          unidade: {
            type: 'string',
            description: 'Número ou nome da unidade (ex: "1", "2", "3", "Centro", "Simus", "Vila Olímpia"). Deixe vazio para consultar todas.',
          },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'registrar_origem_lead',
      description: 'Registra de onde o cliente conheceu a Bubble Box (Instagram, Google, indicação, passando na rua ou outro). Use assim que o cliente responder essa pergunta pela primeira vez. Não pergunte de novo se ele já respondeu antes na conversa.',
      parameters: {
        type: 'object',
        properties: {
          origem: {
            type: 'string',
            enum: ['instagram', 'google', 'indicacao', 'passando_na_rua', 'outro'],
            description: 'Categoria mais próxima da resposta do cliente.',
          },
          detalhe: {
            type: 'string',
            description: 'A resposta literal do cliente, como ele disse (ex: "vi no Instagram", "minha vizinha indicou").',
          },
        },
        required: ['origem', 'detalhe'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'transferir_humano',
      description: 'Transfere o atendimento para um humano (o Rafael). Use quando: nota fiscal, problema técnico, estorno, reclamação, fechamento de plano, cliente que pede uma pessoa ou assunto fora da lavanderia. NÃO use para dúvida simples sem resposta na base: nesse caso ofereça chamar a equipe e só transfira se o cliente aceitar. A ferramenta pausa o agente, gera um resumo e notifica o Rafael pelo WhatsApp.',
      parameters: {
        type: 'object',
        properties: {
          motivo: {
            type: 'string',
            description: 'Motivo da transferência (ex: "nota fiscal", "problema técnico", "fechamento de plano", "reclamação")',
          },
        },
        required: ['motivo'],
      },
    },
  },
];

// As mesmas ferramentas no formato da API da Anthropic
const toolsClaude = tools.map((t) => ({
  name: t.function.name,
  description: t.function.description,
  input_schema: t.function.parameters,
}));

// Executar uma ferramenta (conversationId e clientId necessários para transferir_humano)
async function executeTool(name, args, conversationId, clientId) {
  switch (name) {
    case 'constituicao': {
      const conteudo = getConstituicao();
      if (!conteudo) return 'A base de conhecimento está vazia. Não tenho dados da empresa.';
      return conteudo;
    }
    case 'vmlav_status': {
      return await consultarVMLav(args.unidade);
    }
    case 'registrar_origem_lead': {
      return await registrarOrigemLead(conversationId, args.origem, args.detalhe);
    }
    case 'transferir_humano': {
      return await transferirParaHumano(conversationId, clientId, args.motivo || 'não especificado');
    }
    default:
      return `Ferramenta "${name}" não encontrada.`;
  }
}

// ==========================================
// MEMÓRIA (Supabase)
// ==========================================

// Buscar ou criar conversa para um cliente
async function getOrCreateConversation(clientId) {
  if (!clientId) return null; // sem o contato não há conversa (antes virava erro no banco)
  // Tentar encontrar conversa existente
  const { data: existing } = await supabase
    .from('conversas')
    .select('*')
    .eq('client_id', clientId)
    .single();

  if (existing) return existing;

  // Criar nova conversa
  const { data: created, error } = await supabase
    .from('conversas')
    .insert({ client_id: clientId })
    .select()
    .single();

  if (error) {
    console.error('Erro ao criar conversa:', error);
    return null;
  }
  return created;
}

// Salvar mensagem no Supabase
async function saveMessage(conversationId, role, content) {
  const { error } = await supabase.from('mensagens').insert({
    conversa_id: conversationId,
    role: role, // 'user', 'assistant' ou 'humano'
    content: content,
  });
  if (error) console.error('Erro ao salvar mensagem:', error);
}

// Carregar as últimas N mensagens de uma conversa (busca as mais novas e devolve em ordem
// cronológica). Antes buscava as N mais ANTIGAS: em conversa com mais de N mensagens o
// agente respondia sem ver a mensagem atual — e o Sonnet 5 recusa (histórico terminando
// em mensagem do assistente), o que virava "tive um problema técnico".
async function loadMessages(conversationId, limit = 20) {
  const { data, error } = await supabase
    .from('mensagens')
    .select('role, content, created_at')
    .eq('conversa_id', conversationId)
    .order('created_at', { ascending: false })
    .limit(limit);

  if (error) {
    console.error('Erro ao carregar mensagens:', error);
    return [];
  }
  return (data || []).reverse();
}

// Atualizar timestamp da conversa
async function touchConversation(conversationId) {
  await supabase
    .from('conversas')
    .update({ updated_at: new Date().toISOString() })
    .eq('id', conversationId);
}

// ==========================================
// CHAT — o cérebro do agente
// ==========================================

async function chat(clientId, userMessage) {
  // 1. Buscar ou criar conversa
  const conversation = await getOrCreateConversation(clientId);
  if (!conversation) {
    return 'Desculpe, estou com um problema técnico. Tente novamente em instantes.';
  }

  await sincronizarComPainel(conversation, clientId);

  // 1b. Conversa com o Rafael: o agente só registra e fica quieto. Não há volta automática
  // por tempo (decisão de 24/09) — o agente só volta quando o Rafael manda a frase de
  // devolução (FRASE_DEVOLUCAO), tratada no webhook.
  if (conversation.status === 'humano') {
    await saveMessage(conversation.id, 'user', userMessage);
    await touchConversation(conversation.id);
    return null; // null = não responder (o humano está no controle)
  }

  // 2. Salvar a mensagem do cliente
  await saveMessage(conversation.id, 'user', userMessage);

  // 3. Carregar histórico (últimas 20 mensagens)
  const history = await loadMessages(conversation.id);

  // 4. Montar mensagens para o modelo (o Claude não aceita fala vazia; falas seguidas do mesmo
  // lado ele junta sozinho)
  const system = getSystemPrompt(conversation);
  // O modelo não vê as datas: uma pausa longa vira uma marca na fala do cliente que volta,
  // senão ele trata o que foi dito semanas atrás como se fosse agora (caso Katia, 09/12/2026)
  const PAUSA_MS = 12 * 3600e3;
  let anterior = null;
  const messages = history
    .filter((msg) => msg.content && String(msg.content).trim())
    .map((msg) => {
      let content = String(msg.content);
      const quando = msg.created_at ? Date.parse(msg.created_at) : null;
      if (msg.role === 'user' && anterior && quando && quando - anterior > PAUSA_MS) {
        const dias = Math.round((quando - anterior) / 864e5);
        const data = new Date(quando).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit' });
        content = `[${dias >= 1 ? `${dias} dia${dias > 1 ? 's' : ''}` : 'horas'} depois, em ${data}: atendimento novo]\n${content}`;
      }
      if (quando) anterior = quando;
      return { role: msg.role === 'humano' ? 'assistant' : msg.role, content };
    });
  // O Claude exige começar pela fala do cliente. Conversa que começou por nós (check-in do
  // primeiro ciclo) ganha uma abertura — não dá para cortar: o check-in diz a unidade.
  if (messages.length && messages[0].role !== 'user') {
    messages.unshift({ role: 'user', content: '[Início da conversa: a Bubble Box escreveu primeiro para este cliente.]' });
  }

  // 5. Loop de ferramentas — o modelo pode chamar ferramentas várias vezes
  let response;
  let maxIterations = 5; // segurança
  // Texto que o modelo escreve ANTES de chamar uma ferramenta (ex.: "a unidade está fechada")
  // — antes se perdia; agora entra na resposta final.
  const textosAntes = [];

  while (maxIterations > 0) {
    maxIterations--;

    // O SDK da Anthropic já tenta de novo sozinho em falha passageira (2 vezes)
    try {
      response = await perguntarClaude({ system, messages, tools: toolsClaude, maxTokens: 4000 });
    } catch (err) {
      anotarErro('ia', err);
      throw err;
    }

    if (response.stop_reason === 'refusal') {
      anotarErro('ia', `o modelo recusou (${response.stop_details?.category || 'sem categoria'})`);
      return 'Desculpe, estou com dificuldade para processar. Pode repetir?';
    }

    const textoAgora = textoDa(response);

    // Se o modelo terminou (não quer usar ferramenta)
    if (response.stop_reason !== 'tool_use') {
      if (response.stop_reason === 'max_tokens') anotarErro('ia', 'resposta cortada pelo limite de tamanho');
      // Vale a resposta final, que o modelo reescreve completa depois das ferramentas (ver aviso
      // abaixo). Juntar com o texto de antes da ferramenta deixava a saudação no fim às vezes.
      // O texto de antes só entra se a resposta final vier vazia.
      const assistantMessage = (textoAgora.trim() ? [textoAgora] : textosAntes)
        .map((t) => t.trim()).filter(Boolean).join('\n\n')
        // Negrito do WhatsApp é *um* asterisco; **dois** aparecem sobrando na tela do cliente
        .replace(/\*\*([^*\n]+)\*\*/g, '*$1*');
      if (!assistantMessage) return 'Desculpe, estou com dificuldade para processar. Pode repetir?';

      // 6. Salvar resposta do agente
      await saveMessage(conversation.id, 'assistant', assistantMessage);
      await touchConversation(conversation.id);

      return assistantMessage;
    }

    // Se o modelo quer usar ferramenta(s)
    if (textoAgora) textosAntes.push(textoAgora);
    messages.push({ role: 'assistant', content: response.content });

    const resultados = [];
    for (const toolCall of response.content.filter((b) => b.type === 'tool_use')) {
      const toolName = toolCall.name;
      const toolArgs = toolCall.input || {};

      console.log(`🔧 Ferramenta: ${toolName}`, toolArgs);

      const toolResult = await executeTool(toolName, toolArgs, conversation.id, clientId);

      resultados.push({
        type: 'tool_result',
        tool_use_id: toolCall.id,
        content: typeof toolResult === 'string' ? toolResult : JSON.stringify(toolResult),
      });
    }
    // Só a resposta final chega ao cliente: avisa o modelo para reescrevê-la inteira, na ordem
    // (saudação primeiro), incluindo o que ele já tinha escrito antes da ferramenta.
    resultados.push({
      type: 'text',
      text: '[Sistema: o texto que você escreveu nesta vez, antes de usar a ferramenta, ainda não foi enviado. Escreva agora a resposta final completa, na ordem natural, aproveitando aquele texto. As respostas anteriores da conversa o cliente já recebeu: se você já se apresentou nelas, não se apresente de novo.]',
    });
    // todos os resultados juntos numa só mensagem; volta pro while e o modelo pensa de novo
    messages.push({ role: 'user', content: resultados });
  }

  // Segurança: se saiu do loop sem resposta
  return 'Desculpe, estou com dificuldade para processar. Pode repetir?';
}

// ==========================================
// ROTAS
// ==========================================

// Sandbox: página de teste
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// API de chat (sandbox e futuro webhook do WAHA)
app.post('/chat', async (req, res) => {
  try {
    const { clientId, message } = req.body;

    if (!message) {
      return res.status(400).json({ error: 'Mensagem vazia' });
    }

    // Se não vier clientId, usa um aleatório (sandbox)
    const id = clientId || `sandbox-${Date.now()}`;

    const reply = await chat(id, message);

    // Se reply é null, o agente está pausado (humano no controle)
    if (reply === null) {
      return res.json({ reply: '⏸️ Este atendimento está sendo feito por um humano. Aguarde.' });
    }

    res.json({ reply });
  } catch (err) {
    console.error('❌ Erro no chat:', err);
    anotarErro('chat', err);
    res.status(500).json({ error: 'Erro interno. Tente novamente.' });
  }
});

// Webhook para conexão com o WhatsApp (WAHA)
// A sessão do WAHA precisa assinar o evento "message.any": é ele que avisa também das
// mensagens que SAEM do número da Bubble Box (fromMe) — as do agente e as do Rafael.
// O evento "message" (só as recebidas) continua aceito para não quebrar na transição.
app.post('/waha/webhook', async (req, res) => {
  try {
    const payload = req.body;
    const p = payload.payload;

    // Ignorar eventos que não sejam mensagens
    if (!['message', 'message.any'].includes(payload.event) || !p) {
      return res.status(200).send('Event ignored');
    }

    // Resposta ao WAHA imediata para confirmar recebimento (evitar retries)
    res.status(200).send('OK');

    // Só a sessão configurada: na troca de WAHA, o antigo pode continuar ligado no mesmo número
    // (ex.: avisos do n8n) sem o agente responder duas vezes
    if (process.env.WAHA_SESSION && payload.session && payload.session !== process.env.WAHA_SESSION) return;

    const naoECliente = (id) => /(@broadcast|@g\.us|@newsletter)$/.test(String(id));

    // 1. Mensagens que SAÍRAM do número da Bubble Box
    if (p.fromMe) {
      const texto = p.body || '';
      if (foiOAgente(texto)) return; // o próprio agente (ou o check-in) que mandou
      const destino = destinoDaMensagem(p);
      if (!destino) {
        // Até 09/12 isso virava "Erro ao criar conversa" e a resposta da equipe se perdia
        console.warn(`[WAHA] mensagem enviada pelo número sem o contato de destino (campos: ${Object.keys(p).join(',')} | _data: ${Object.keys(p._data || {}).join(',')})`);
        return;
      }
      if (naoECliente(destino) || await quemRecebeAvisos(destino)) return;
      await rafaelRespondeu(await idDoCliente(destino), texto);
      return;
    }

    // 2. Mensagens enviadas PELO CLIENTE
    const clientId = p.from;
    const messageBody = (p.body || '').substring(0, 2000);

    // Status do WhatsApp, grupos e canais não são clientes: o agente não responde
    if (naoECliente(clientId)) return;

    // Rafael e Nathalia: caminho próprio. Sem a mensagem achada no WhatsApp, ninguém passa por eles.
    const daEquipe = await quemRecebeAvisos(clientId);
    if (daEquipe) return void naVezDe(daEquipe, () => atenderEquipe(daEquipe, clientId, p, messageBody));

    console.log(`[WAHA] Message from ${clientId}: ${messageBody}`);

    // Detectar se a mensagem e midia (imagem, audio, video, etc.)
    const hasMedia = p.hasMedia ||
      ['image', 'audio', 'ptt', 'video', 'document', 'sticker'].includes(p.type);

    // Mídia sem texto: com o Rafael no controle, só registra (ele vê no celular);
    // com o agente, avisa que ele só lê texto
    if (hasMedia && !messageBody) {
      const conversa = await getOrCreateConversation(clientId);
      if (conversa) await sincronizarComPainel(conversa, clientId);
      if (conversa && conversa.status === 'humano') {
        await saveMessage(conversa.id, 'user', `[cliente enviou ${p.type || 'mídia'}]`);
        await touchConversation(conversa.id);
        return;
      }
      await enviarWhatsApp(clientId, 'Oi, Bubble Lover! No momento eu so consigo ler mensagens em texto. Pode me escrever o que precisa?');
      console.log(`[WAHA] Reply sent to ${clientId} (media fallback)`);
      return;
    }

    if (messageBody) receberDoCliente(clientId, messageBody);
  } catch (err) {
    console.error('❌ Erro no webhook WAHA:', err);
    anotarErro('whatsapp', err);
    if (!res.headersSent) {
      res.status(500).send('Error');
    }
  }
});

// ==========================================
// MENSAGENS DO RAFAEL E DA NATHALIA
// ==========================================
// O endereço do webhook é público e o WAHA não assina o que manda: qualquer um poderia se passar por eles
// e fechar uma loja ou publicar no Google. Por isso a mensagem só vale se existir na conversa, no WAHA.
const usadas = new Map(); // id da mensagem -> expira; cada uma vale uma vez só
const codigoDaMensagem = (id) => String((id && id._serialized) || id || '').split('_').pop();
const ESPERA_CONFERIR_MS = Number(process.env.ESPERA_CONFERIR_MS || 1000);
async function mensagemVerdadeira(clientId, p) {
  const codigo = codigoDaMensagem(p.id);
  if (codigo.length < 8) return false;
  for (let i = 0; i < 4; i++) { // o WAHA pode avisar um instante antes de guardar
    if (i) await new Promise((r) => setTimeout(r, ESPERA_CONFERIR_MS));
    try {
      const r = await fetch(`${process.env.WAHA_API_URL}/api/${encodeURIComponent(sessaoWaha())}/chats/${encodeURIComponent(clientId)}/messages?limit=30&downloadMedia=false`,
        { headers: { Accept: 'application/json', 'X-Api-Key': process.env.WAHA_API_KEY || '' }, signal: AbortSignal.timeout(15000) });
      const lista = await r.json();
      const m = Array.isArray(lista) && lista.find((x) => codigoDaMensagem(x.id) === codigo);
      if (!m) continue;
      if (m.fromMe || (m.body || '') !== (p.body || '') || Math.abs(Date.now() / 1000 - m.timestamp) > 15 * 60) return false;
      for (const [k, v] of usadas) if (v < Date.now()) usadas.delete(k);
      if (usadas.has(codigo)) return false;
      usadas.set(codigo, Date.now() + 60 * 60e3);
      return true;
    } catch (err) { console.error('⚠️  Conferência da mensagem:', err.message); }
  }
  return false;
}

// Uma mensagem de cada vez por pessoa, na ordem em que chegaram
const vezes = new Map();
function naVezDe(pessoa, fn) {
  const p = (vezes.get(pessoa.telefone) || Promise.resolve()).then(fn).catch((err) => { console.error('❌ Equipe:', err); anotarErro('equipe', err); });
  vezes.set(pessoa.telefone, p);
  return p;
}

// Só estes dois números dão ordens e consultam a produção. Fixo aqui de propósito (pedido do Rafael em 16/12/2026):
// incluir alguém em AVISOS_TAMBEM não dá este acesso.
const EQUIPE_FIXA = ['5515981764442', '554198242119'];
// Rafael e Nathalia têm as mesmas funções (pedido do Rafael em 19/12/2026).
const temTudo = (pessoa) => !!pessoa && (pessoa === RECEBEM_AVISOS[0] || EQUIPE_FIXA.includes(pessoa.telefone));

async function atenderEquipe(pessoa, clientId, p, texto) {
  const responder = (t) => enviarWhatsApp(clientId, t, { ignorarControle: true });
  if (!(await mensagemVerdadeira(clientId, p))) {
    console.warn('[Equipe] mensagem não encontrada no WhatsApp: ignorada');
    anotarErro('equipe', 'mensagem em nome da equipe não confirmada no WhatsApp (ignorada)');
    return;
  }
  const outros = RECEBEM_AVISOS.filter((x) => x !== pessoa);
  const citada = p.replyTo && p.replyTo.body;
  if (!texto) return responder('Por aqui eu só leio texto. Pode escrever?');

  // Comandos do dono (PAUSAR / RETOMAR / STATUS CHECKIN)
  const comando = comandoCheckin(texto);
  if (comando && temTudo(pessoa)) return responder(await controlarCheckin(comando));

  const podeMandar = EQUIPE_ATIVO && EQUIPE_FIXA.includes(pessoa.telefone);
  const guardar = async (role, t) => { const c = await getOrCreateConversation(clientId); if (c) await saveMessage(c.id, role, t); return c; };

  // Confirmação de uma ordem (feche, reinicie). Citando outra mensagem, o "ok" não é para a ordem.
  if (podeMandar && (!citada || citada.includes('responda *confirmo*'))) {
    const c = equipe.confirmar(pessoa, texto);
    if (c) {
      await responder(c.resposta);
      await guardar('user', texto);
      const fim = c.executar ? await c.executar() : null;
      if (fim) await responder(fim);
      await guardar('assistant', fim || c.resposta);
      return;
    }
  }

  // Aprovação ou ajuste da resposta a uma avaliação do Google
  if (AVALIACOES_ATIVO && aprovaAvaliacoes(pessoa)) {
    const r = await avaliacoes.responder(texto, citada, { quem: pessoa.nome, outroAviso: vigia.temAberto() });
    if (r) {
      for (const t of [].concat(r.resposta)) await responder(t);
      if (r.paraOsOutros && outros.length) await avisarEquipe(r.paraOsOutros, 'avaliacoes', outros);
      return;
    }
  }

  // Resposta a um aviso de máquina ocupada sem compra ("fui eu")
  const resposta = await vigia.responder(texto, citada, async (system, t) =>
    textoDa(await perguntarClaude({ system, messages: [{ role: 'user', content: t }], maxTokens: 2000 })));
  if (resposta) {
    await responder(resposta);
    if (outros.length) await avisarEquipe(`ℹ️ *${pessoa.nome}* respondeu ao aviso de máquina ocupada:\n"${texto.slice(0, 300)}"`, 'vigia', outros);
    return;
  }
  if (!podeMandar) return receberDoCliente(clientId, texto);

  // Perguntas e ordens
  try {
    const conversa = await guardar('user', citada ? `[citando: "${citada.slice(0, 500)}"]\n${texto}` : texto);
    const recentes = (conversa ? await loadMessages(conversa.id, 14) : []).filter((m) => m.content && Date.now() - Date.parse(m.created_at) < 12 * 3600e3)
      .map((m) => ({ role: m.role === 'user' ? 'user' : 'assistant', content: String(m.content) }));
    while (recentes.length && recentes[0].role !== 'user') recentes.shift();
    const historico = recentes.length && recentes[recentes.length - 1].role === 'user' ? recentes : [{ role: 'user', content: texto }];
    const t = await equipe.conversar(pessoa, historico);
    await responder(t);
    await guardar('assistant', t);
  } catch (err) {
    console.error('❌ Equipe:', err.message); anotarErro('equipe', err);
    await responder('Tive um problema para responder agora. Pode repetir em instantes? Nenhuma ordem foi executada.');
  }
}

// ==========================================
// RAFAEL ASSUME A CONVERSA
// ==========================================
// Regra de 24/09: se o Rafael responde um cliente pelo celular, o agente sai daquela
// conversa e só volta quando o Rafael manda a frase padrão de devolução. A mensagem dele
// fica no histórico, para o agente saber o que foi combinado quando voltar.
const FRASE_DEVOLUCAO = 'vou encerrar o seu atendimento';

function semAcento(t) {
  return String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

// Para quem a mensagem que SAIU do número foi enviada. O WAHA nem sempre manda o "to":
// o contato também vem no id da mensagem ("true_<contato>_<código>") ou em _data.
function destinoDaMensagem(p) {
  const doId = String(p.id || '').match(/^true_([^_]+@[^_]+)_/);
  return p.to || (doId && doId[1]) || p._data?.key?.remoteJid || p._data?.to || null;
}

async function rafaelRespondeu(clientId, texto) {
  const conversa = await getOrCreateConversation(clientId);
  if (!conversa) return;
  const devolve = semAcento(texto).includes(FRASE_DEVOLUCAO);
  const registro = texto || '[Rafael enviou uma mídia]';

  // Já está no histórico (ex.: resposta do próprio agente que a memória do servidor perdeu
  // num reinício)? Não grava de novo.
  const { data: ultimas } = await supabase.from('mensagens').select('content')
    .eq('conversa_id', conversa.id).order('created_at', { ascending: false }).limit(5);
  if ((ultimas || []).some((m) => chaveTexto(m.content) === chaveTexto(registro))) return;

  await saveMessage(conversa.id, 'humano', registro);

  // Com o painel, é ele quem decide se a conversa está com o agente ou com a equipe
  // (sincronizarComPainel). Aqui só guardamos a fala, para o agente saber o que foi combinado.
  if (PAINEL_URL) {
    await touchConversation(conversa.id);
    console.log(`[WAHA] resposta da equipe gravada no histórico de ${clientId}`);
    return;
  }
  await supabase
    .from('conversas')
    .update({ status: devolve ? 'agente' : 'humano', updated_at: new Date().toISOString() })
    .eq('id', conversa.id);

  if (devolve) console.log(`[WAHA] Rafael devolveu ${clientId} para o agente`);
  else if (conversa.status !== 'humano') console.log(`[WAHA] Rafael assumiu ${clientId} — agente pausado nessa conversa`);
}

// Mensagem digitada no celular pode chegar com o telefone (@c.us), mas a conversa do
// cliente está gravada no código interno (@lid) — traduzimos pelo WAHA
async function idDoCliente(chatId) {
  const m = String(chatId).match(/^(\d+)@c\.us$/);
  if (!m || !process.env.WAHA_API_URL) return chatId;
  try {
    const sessao = encodeURIComponent(process.env.WAHA_SESSION || 'default');
    const r = await fetch(`${process.env.WAHA_API_URL}/api/${sessao}/lids/pn/${m[1]}`, {
      headers: { Accept: 'application/json', 'X-Api-Key': process.env.WAHA_API_KEY || '' },
    });
    return (await r.json()).lid || chatId;
  } catch (err) {
    console.error('⚠️  Não consegui traduzir o contato para @lid:', err.message);
    return chatId;
  }
}

// ==========================================
// JUNTAR MENSAGENS SEGUIDAS DO CLIENTE
// ==========================================
// Cliente costuma mandar várias mensagens seguidas ("Cara é verdade" / "esqueci"). Esperamos
// ele parar de digitar e respondemos tudo de uma vez — antes saía uma resposta para cada.
// Enquanto o agente responde, o que chegar fica guardado para a rodada seguinte.
const ESPERA_CLIENTE_MS = 8000;
const filas = new Map(); // clientId -> { textos, timer, ocupado }

function receberDoCliente(clientId, texto) {
  let f = filas.get(clientId);
  if (!f) filas.set(clientId, (f = { textos: [], timer: null, ocupado: false }));
  f.textos.push(texto);
  clearTimeout(f.timer);
  f.timer = setTimeout(() => processarFila(clientId), ESPERA_CLIENTE_MS);
}

async function processarFila(clientId) {
  const f = filas.get(clientId);
  if (!f || f.ocupado || !f.textos.length) return; // ocupado: reprocessa ao terminar
  f.ocupado = true;
  try {
    await responderCliente(clientId, f.textos.splice(0).join('\n'));
  } finally {
    f.ocupado = false;
    if (f.textos.length) {
      clearTimeout(f.timer);
      f.timer = setTimeout(() => processarFila(clientId), ESPERA_CLIENTE_MS);
    } else {
      filas.delete(clientId);
    }
  }
}

async function responderCliente(clientId, texto) {
  try {
    const reply = await chat(clientId, texto);
    // Despedida de uma transferência feita agora: sai mesmo com a conversa já com a equipe
    const transferiu = transferidasAgora.delete(clientId);
    // Se a resposta for null, o Rafael está no controle
    if (reply) {
      await enviarWhatsApp(clientId, reply, { ignorarControle: transferiu });
      console.log(`[WAHA] Reply sent to ${clientId}`);
    }
  } catch (chatErr) {
    console.error(`Erro no chat para ${clientId}:`, chatErr.message);
    try {
      await enviarWhatsApp(clientId, 'Desculpe, tive um problema tecnico momentaneo. Pode repetir sua mensagem?');
    } catch (sendErr) {
      console.error('Erro ao enviar fallback:', sendErr.message);
    }
  }
}

// ==========================================
// CONTROLE DO CHECK-IN PELO WHATSAPP DO DONO
// ==========================================
// O Rafael manda "PAUSAR CHECKIN", "RETOMAR CHECKIN" ou "STATUS CHECKIN" do celular dele
// para o WhatsApp da Bubble Box. A fila e o interruptor vivem no n8n (memória do fluxo),
// então aqui só repassamos o comando e devolvemos a resposta para ele.
const DONO_TELEFONE = process.env.RAFAEL_PHONE && process.env.RAFAEL_PHONE !== '5515999999999'
  ? process.env.RAFAEL_PHONE : '5515981764442';
const N8N_CHECKIN_CONTROLE = 'https://auto.prosa.app.br/webhook/checkin-controle';

// Quem recebe os avisos (transferência de cliente, fechamento, vigia das lojas): o Rafael e os
// números de AVISOS_TAMBEM, no formato "Nome:5541999999999,Outro:55...".
// Rafael e Nathalia (EQUIPE_FIXA) têm as mesmas funções: check-in, aprovar avaliações, relatório do dia.
const RECEBEM_AVISOS = [{ nome: 'Rafael', telefone: DONO_TELEFONE },
  ...(process.env.AVISOS_TAMBEM || '').split(',').map((x) => x.split(':').map((y) => y.trim()))
    .filter(([nome, tel]) => nome && /^\d{12,13}$/.test(tel || '')).map(([nome, telefone]) => ({ nome, telefone }))];

function comandoCheckin(texto) {
  const t = String(texto || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toUpperCase().replace(/[^A-Z ]/g, ' ').replace(/\s+/g, ' ').trim().replace('CHECK IN', 'CHECKIN');
  const m = t.match(/^(PAUSAR|RETOMAR|STATUS) CHECKIN$/);
  return m ? m[1].toLowerCase() : null;
}

// Os clientes chegam como código interno (@lid); descobrimos o código do Rafael no WAHA uma vez
async function quemRecebeAvisos(clientId) {
  for (const x of RECEBEM_AVISOS) {
    if (clientId === `${x.telefone}@c.us`) return x;
    if (!x.lid && process.env.WAHA_API_URL) {
      try {
        const sessao = encodeURIComponent(process.env.WAHA_SESSION || 'default');
        const r = await fetch(`${process.env.WAHA_API_URL}/api/${sessao}/lids/pn/${x.telefone}`, {
          headers: { Accept: 'application/json', 'X-Api-Key': process.env.WAHA_API_KEY || '' },
        });
        x.lid = (await r.json()).lid || null;
      } catch (err) {
        console.error(`⚠️  Não consegui descobrir o código do WhatsApp de ${x.nome}:`, err.message);
      }
    }
    if (x.lid && clientId === x.lid) return x;
  }
  return null;
}

async function controlarCheckin(acao) {
  try {
    const r = await fetch(N8N_CHECKIN_CONTROLE, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-checkin-token': process.env.CHECKIN_TOKEN || '' },
      body: JSON.stringify({ acao }),
    });
    if (!r.ok) throw new Error(`n8n respondeu ${r.status}`);
    const s = await r.json();
    const situacao = s.pausado ? '⏸️ *Check-ins PAUSADOS*' : '▶️ *Check-ins ATIVOS*';
    return `${situacao}\n📋 Na fila: ${s.fila}\n📨 Enviados hoje: ${s.enviadosHoje} de ${s.limite}`;
  } catch (err) {
    console.error('❌ Erro ao controlar check-in:', err.message);
    return '⚠️ Não consegui falar com a automação de check-in agora. Tente de novo em alguns minutos.';
  }
}

// O WhatsApp avisa de volta toda mensagem que sai do número (fromMe). Anotamos o que o
// agente enviou ANTES de enviar (o aviso pode chegar antes da resposta do WAHA): o que
// sair do número e não estiver aqui foi digitado pelo Rafael.
const enviadasPeloAgente = new Map(); // texto -> expira em (ms)
const chaveTexto = (t) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, 500);

function foiOAgente(texto) {
  const expira = enviadasPeloAgente.get(chaveTexto(texto));
  return !!expira && expira > Date.now();
}

async function enviarWhatsApp(chatId, text, { ignorarControle = false } = {}) {
  text = String(text).replace(/\*\*(.+?)\*\*/g, '*$1*'); // negrito do WhatsApp é com 1 asterisco
  const agora = Date.now();
  for (const [k, expira] of enviadasPeloAgente) if (expira < agora) enviadasPeloAgente.delete(k);
  enviadasPeloAgente.set(chaveTexto(text), agora + 10 * 60 * 1000);

  // Com o painel: ele grava a mensagem como "Agente" e envia pelo WAHA dele
  if (PAINEL_URL) {
    const r = await painel('POST', '', { session: sessaoWaha(), chatId, text, ignorarControle });
    if (r.status === 409) console.log(`[Painel] ${chatId} está com a equipe — resposta do agente não enviada`);
    else if (!r.ok) console.error(`⚠️  Painel recusou o envio (${r.status}) para ${chatId}`);
    return r;
  }

  if (!process.env.WAHA_API_URL) return console.log(`[WAHA Simulado] para ${chatId}: ${text}`);
  return fetch(`${process.env.WAHA_API_URL}/api/sendText`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Api-Key': process.env.WAHA_API_KEY || '' },
    body: JSON.stringify({ session: sessaoWaha(), chatId, text }),
  });
}

// ==========================================
// PAINEL DE ATENDIMENTO (Capitalcon)
// ==========================================
// O número da Bubble Box é atendido no painel da equipe. O painel é quem decide se a conversa
// está com o agente ou com a equipe (botões Assumir / Devolver ao agente, resposta pelo
// celular, frase de devolução). Antes de responder, o agente pergunta ao painel.
const PAINEL_URL = (process.env.PAINEL_URL || '').replace(/\/$/, '');
const transferidasAgora = new Set(); // clientId: transferiu nesta rodada (a despedida ainda sai)
const sessaoWaha = () => process.env.WAHA_SESSION || 'default';

async function painel(method, query, body) {
  try {
    const r = await fetch(`${PAINEL_URL}/api/agente${query}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'x-agente-token': process.env.PAINEL_AGENTE_TOKEN || '' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30000), // painel travado não pode prender o agente
    });
    return { ok: r.ok, status: r.status, dados: await r.json().catch(() => ({})) };
  } catch (err) {
    console.error('⚠️  Painel fora do ar:', err.message);
    return { ok: false, status: 0, dados: {} };
  }
}

// Agente transfere (humano) ou retoma (agente) a conversa no painel
async function painelControle(clientId, controller, motivo) {
  if (!PAINEL_URL) return;
  const r = await painel('PATCH', '', { session: sessaoWaha(), chatId: clientId, controller, motivo });
  if (!r.ok) console.error(`⚠️  Não consegui avisar o painel (${r.status}) sobre ${clientId}`);
}

// Copia para a memória do agente quem está atendendo segundo o painel
async function sincronizarComPainel(conversa, clientId) {
  if (!PAINEL_URL) return;
  const q = `?session=${encodeURIComponent(sessaoWaha())}&chatId=${encodeURIComponent(clientId)}`;
  const r = await painel('GET', q);
  const controller = r.dados && r.dados.controller;
  if (!r.ok || !['agente', 'humano'].includes(controller) || controller === conversa.status) return;
  conversa.status = controller;
  await supabase.from('conversas').update({ status: controller, updated_at: new Date().toISOString() }).eq('id', conversa.id);
  console.log(`[Painel] ${clientId} agora com ${controller === 'agente' ? 'o agente' : 'a equipe'}`);
}

// ==========================================
// CHECK-IN DO PRIMEIRO CICLO (chamado pelo n8n)
// ==========================================
// O n8n detecta na VMLav o primeiro ciclo de um cliente e chama esta rota com a
// mensagem já sorteada. O WhatsApp identifica os clientes por um código interno
// (@lid), não pelo telefone — e é com esse código que a resposta do cliente volta.
// Por isso a conversa é gravada no @lid: quando ele responder, o agente enxerga
// a pergunta no histórico e segue (link de avaliação ou transferência).
app.post('/checkin', async (req, res) => {
  if (!process.env.CHECKIN_TOKEN || req.get('x-checkin-token') !== process.env.CHECKIN_TOKEN) {
    return res.status(401).json({ enviado: false, motivo: 'não autorizado' });
  }
  const { telefone, mensagem } = req.body || {};
  const digitos = String(telefone || '').replace(/\D/g, '');
  if (!mensagem || digitos.length < 10) {
    return res.status(400).json({ enviado: false, motivo: 'telefone ou mensagem inválidos' });
  }
  const numero = digitos.startsWith('55') && digitos.length >= 12 ? digitos : `55${digitos}`;
  const sessao = sessaoWaha();
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Api-Key': process.env.WAHA_API_KEY || '' };

  try {
    const r = await fetch(`${process.env.WAHA_API_URL}/api/contacts/check-exists?phone=${numero}&session=${encodeURIComponent(sessao)}`, { headers });
    const contato = await r.json();
    if (!contato.numberExists || !contato.chatId) return res.json({ enviado: false, motivo: 'telefone sem WhatsApp' });

    const conversa = await getOrCreateConversation(contato.chatId);
    if (!conversa) return res.status(500).json({ enviado: false, motivo: 'não consegui abrir a conversa' });
    await sincronizarComPainel(conversa, contato.chatId);
    if (conversa.status === 'humano') return res.json({ enviado: false, motivo: 'cliente em atendimento humano' });

    const envio = await enviarWhatsApp(contato.chatId, mensagem);
    if (!envio.ok) return res.status(502).json({ enviado: false, motivo: `${PAINEL_URL ? 'Painel' : 'WAHA'} recusou o envio (${envio.status})` });

    await saveMessage(conversa.id, 'assistant', mensagem);
    console.log(`📨 Check-in de primeiro ciclo enviado para ${contato.chatId}`);
    res.json({ enviado: true });
  } catch (err) {
    console.error('❌ Erro no check-in:', err);
    res.status(500).json({ enviado: false, motivo: err.message });
  }
});

// ==========================================
// AVISO DE FECHAMENTO DAS UNIDADES (a partir das 23h)
// ==========================================
// Regras em fechamento.js. Manda pro WhatsApp do Rafael, pelo número da Bubble Box.
// Desliga com FECHAMENTO_ATIVO=false no Coolify.
const { criarMonitor } = require('./fechamento');
const FECHAMENTO_ATIVO = process.env.FECHAMENTO_ATIVO !== 'false' && !!VMLAV_KEY && !!(PAINEL_URL || process.env.WAHA_API_URL);
// Só conta como enviado com confirmação: tenta pelo painel e, se ele falhar, direto pelo WhatsApp.
async function enviarAviso(pessoa, texto, onde) {
  const chatId = `${pessoa.telefone}@c.us`;
  try {
    const r = await enviarWhatsApp(chatId, texto, { ignorarControle: true });
    if (r && r.ok) return true;
    anotarErro(onde, `${PAINEL_URL ? 'painel' : 'WhatsApp'} não enviou o aviso para ${pessoa.nome} (${r ? r.status : 'sem resposta'})`);
    if (PAINEL_URL && process.env.WAHA_API_URL) {
      const d = await fetch(`${process.env.WAHA_API_URL}/api/sendText`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Api-Key': process.env.WAHA_API_KEY || '' },
        body: JSON.stringify({ session: sessaoWaha(), chatId, text: texto }),
        signal: AbortSignal.timeout(30000),
      });
      if (d.ok) { console.log(`[${onde}] painel falhou; aviso enviado direto pelo WhatsApp`); return true; }
      anotarErro(onde, `WhatsApp direto para ${pessoa.nome} também falhou (${d.status})`);
    }
  } catch (err) { anotarErro(onde, err); }
  return false;
}

// Falhou para todos: lança erro, e o monitor tenta de novo na próxima rodada.
// Falhou só para alguns: insiste só com eles, para os outros não receberem repetido.
let aoAvisar = () => {}; // uma ordem esperando confirmação precisa saber que chegou outro aviso no meio
async function avisarEquipe(texto, onde = 'fechamento', pessoas = RECEBEM_AVISOS) {
  aoAvisar();
  const faltam = [];
  for (const x of pessoas) if (!(await enviarAviso(x, texto, onde))) faltam.push(x);
  if (faltam.length === pessoas.length) throw new Error('aviso não enviado; tento de novo na próxima rodada');
  faltam.forEach((x) => insistir(x, texto, onde, 3));
}
function insistir(pessoa, texto, onde, vezes) {
  setTimeout(async () => {
    if (!(await enviarAviso(pessoa, texto, onde)) && vezes > 1) insistir(pessoa, texto, onde, vezes - 1);
  }, Number(process.env.INSISTIR_MS || 60000));
}
const fechamento = criarMonitor({ vmlavKey: VMLAV_KEY, enviar: avisarEquipe });
if (FECHAMENTO_ATIVO) fechamento.iniciar();

// ==========================================
// VIGIA DAS LOJAS (o dia todo)
// ==========================================
// Totem, controle do portão e máquina ocupada sem compra: regras em vigia.js.
// Desliga com VIGIA_ATIVO=false no Coolify. O estado dos portões vem do painel da Bubble (PORTOES_URL).
const { criarVigia } = require('./vigia');
const VIGIA_ATIVO = process.env.VIGIA_ATIVO !== 'false' && !!VMLAV_KEY && !!(PAINEL_URL || process.env.WAHA_API_URL);
const vigia = criarVigia({
  vmlavKey: VMLAV_KEY, portoesUrl: process.env.PORTOES_URL, portoesToken: process.env.AVISOS_TOKEN,
  manutencao: (process.env.MAQUINAS_EM_MANUTENCAO || '').split(',').map(Number).filter(Boolean), // ids da VMLav; vazio = nenhuma
  enviar: (texto) => avisarEquipe(texto, 'vigia'), anotarErro,
});
if (VIGIA_ATIVO) vigia.iniciar();

// ==========================================
// PERGUNTAS E ORDENS DA EQUIPE
// ==========================================
// Regras em equipe.js; quem entra aqui é decidido em atenderEquipe. As ordens vão assinadas para o painel da Bubble.
const { criarEquipe } = require('./equipe');
const EQUIPE_ATIVO = process.env.EQUIPE_ATIVO !== 'false' && !!process.env.EQUIPE_TOKEN && !!process.env.PORTOES_URL && !!VMLAV_KEY && !!process.env.WAHA_API_URL;
const equipe = criarEquipe({
  vmlavKey: VMLAV_KEY, painelUrl: process.env.PORTOES_URL, painelToken: process.env.EQUIPE_TOKEN,
  manutencao: (process.env.MAQUINAS_EM_MANUTENCAO || '').split(',').map(Number).filter(Boolean),
  ia: ({ system, messages, tools }) => perguntarClaude({ system, messages, tools, maxTokens: 6000 }),
  constituicao: () => getConstituicao() || 'A base de conhecimento está vazia.',
  avisarOutros: async (pessoa, texto) => { const outros = RECEBEM_AVISOS.filter((x) => x !== pessoa); if (outros.length) await avisarEquipe(texto, 'equipe', outros); },
  anotarErro,
});
aoAvisar = equipe.chegouAviso;

// ==========================================
// AVALIAÇÕES DO GOOGLE
// ==========================================
// Regras em avaliacoes.js. Todos da lista recebem; Rafael e Nathalia aprovam (AVALIACOES_TODOS_APROVAM=true libera os outros).
// Para conectar: abrir /google/autorizar e clicar em Permitir com a conta da Bubble Box.
const { criarAvaliacoes } = require('./avaliacoes');
const AVALIACOES_ATIVO = process.env.AVALIACOES_ATIVO !== 'false' && !!process.env.GOOGLE_CLIENT_ID && !!process.env.GOOGLE_CLIENT_SECRET;
const aprovaAvaliacoes = (pessoa) => temTudo(pessoa) || process.env.AVALIACOES_TODOS_APROVAM === 'true';
// A memória fica no banco do agente, numa conversa reservada (não é de cliente): vale a linha mais nova.
const memoriaReservada = (nome) => ({
  async carregar() {
    const c = await supabase.from('conversas').select('id').eq('client_id', nome).maybeSingle();
    if (c.error) throw new Error(`memória: ${c.error.message}`);
    if (!c.data) return {};
    const m = await supabase.from('mensagens').select('content').eq('conversa_id', c.data.id).order('created_at', { ascending: false }).limit(1);
    if (m.error) throw new Error(`memória: ${m.error.message}`);
    return m.data.length ? JSON.parse(m.data[0].content) : {};
  },
  async guardar(dados) {
    const conversa = await getOrCreateConversation(nome);
    if (!conversa) throw new Error('memória: não abriu a conversa reservada');
    const n = await supabase.from('mensagens').insert({ conversa_id: conversa.id, role: 'humano', content: JSON.stringify(dados) }).select('id').single();
    if (n.error) throw new Error(`memória: ${n.error.message}`);
    await supabase.from('mensagens').delete().eq('conversa_id', conversa.id).neq('id', n.data.id);
  },
});
const avaliacoes = criarAvaliacoes({
  clientId: process.env.GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET,
  retorno: process.env.GOOGLE_RETORNO || 'https://agente.capitalconecta.com.br/google/retorno',
  anotarErro,
  ...memoriaReservada('sistema:avaliacoes-google'),
  async perguntar(system, texto) {
    const r = await perguntarClaude({ system, messages: [{ role: 'user', content: texto }], maxTokens: 4000 });
    if (r.stop_reason === 'max_tokens') throw new Error('resposta da IA cortada');
    return textoDa(r);
  },
  // Falhou para quem aprova: lança, e a avaliação volta na próxima rodada.
  async avisar(montar) {
    const aprovam = RECEBEM_AVISOS.filter(aprovaAvaliacoes);
    const outros = RECEBEM_AVISOS.filter((x) => !aprovaAvaliacoes(x));
    await avisarEquipe(montar(true), 'avaliacoes', aprovam);
    if (outros.length) await avisarEquipe(montar(false), 'avaliacoes', outros).catch((err) => anotarErro('avaliacoes', err));
  },
});
if (AVALIACOES_ATIVO) {
  avaliacoes.iniciar();
  app.get('/google/autorizar', (req, res) => res.redirect(avaliacoes.enderecoDeAutorizacao()));
  app.get('/google/retorno', async (req, res) => {
    const um = (v) => (typeof v === 'string' ? v : '');
    const r = await avaliacoes.concluirAutorizacao({ code: um(req.query.code), state: um(req.query.state), error: um(req.query.error) });
    if (r.ok) avaliacoes.rodada().catch((err) => anotarErro('avaliacoes', err)); // já traz as que estão sem resposta
    res.status(r.ok ? 200 : 400).set('Referrer-Policy', 'no-referrer').send(`<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Super Bubble</title><body style="font:18px/1.5 system-ui;max-width:32rem;margin:15vh auto;padding:0 1.5rem"><h1 style="font-size:1.5rem">${r.ok ? 'Conectado' : 'Não conectou'}</h1><p>${r.texto}</p>`);
  });
}

// ==========================================
// RELATÓRIO DO DIA (Rafael e Nathalia)
// ==========================================
// Regras em relatorio.js. Desliga com RELATORIO_ATIVO=false no Coolify.
const { criarRelatorio } = require('./relatorio');
const RELATORIO_ATIVO = process.env.RELATORIO_ATIVO !== 'false' && FECHAMENTO_ATIVO;
const relatorio = criarRelatorio({
  lerVendas: equipe.lerVendas, noiteLiberada: fechamento.noiteLiberada, ...memoriaReservada('sistema:relatorio-diario'),
  enviar: (texto) => avisarEquipe(texto, 'relatorio', RECEBEM_AVISOS.filter(temTudo)), anotarErro,
});
if (RELATORIO_ATIVO) relatorio.iniciar();

// Teste manual: manda agora a situação das unidades pro Rafael (marcada como TESTE)
app.post('/fechamento/teste', async (req, res) => {
  if (!process.env.CHECKIN_TOKEN || req.get('x-checkin-token') !== process.env.CHECKIN_TOKEN) {
    return res.status(401).json({ enviado: false, motivo: 'não autorizado' });
  }
  try {
    res.json({ enviado: true, texto: await fechamento.previa() });
  } catch (err) {
    res.status(500).json({ enviado: false, motivo: err.message });
  }
});

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', agent: 'Super Bubble', versao: VERSAO, modelo: AI_MODEL, painel: !!PAINEL_URL, sessao: sessaoWaha(), fechamento: FECHAMENTO_ATIVO, vigia: VIGIA_ATIVO, portoes: !!process.env.PORTOES_URL, recebemAvisos: RECEBEM_AVISOS.length, equipe: EQUIPE_ATIVO, relatorio: RELATORIO_ATIVO ? { ultimoDia: relatorio.ultimo() } : false, avaliacoes: AVALIACOES_ATIVO ? avaliacoes.situacao() : false, erros: ultimosErros, timestamp: new Date().toISOString() });
});

// ==========================================
// INICIAR SERVIDOR
// ==========================================

app.listen(PORT, () => {
  console.log('');
  console.log('🫧 ============================================');
  console.log('🫧  SUPER BUBBLE — Agente de IA');
  console.log('🫧  Bubble Box Sorocaba');
  console.log('🫧 ============================================');
  console.log('');
  console.log(`✅ Servidor rodando em http://localhost:${PORT}`);
  console.log(`🧪 Sandbox de teste: http://localhost:${PORT}`);
  console.log(`🧠 Modelo: ${AI_MODEL} (esforço ${ESFORCO})`);
  if (!process.env.ANTHROPIC_API_KEY) console.log("ATENÇÃO: falta ANTHROPIC_API_KEY");
  console.log(`💾 Supabase: ${process.env.SUPABASE_URL ? 'conectado' : '⚠️  não configurado'}`);
  console.log(`🏭 VMLav: ${VMLAV_KEY ? 'conectado' : '⚠️  não configurado'}`);
  console.log(`📲 Notificação: ${process.env.WAHA_API_URL ? 'WAHA conectado' : 'log local (WAHA não configurado)'}`);
  console.log(`🗂️  Painel: ${PAINEL_URL ? `${PAINEL_URL} (sessão ${sessaoWaha()})` : 'não configurado — envia direto pelo WAHA'}`);
  console.log('');
});
