// ==========================================
// RELATÓRIO DO DIA (sem IA), só para o Rafael
// ==========================================
// Pedido dele em 16/12/2026, texto aprovado por ele. Sai 10 min depois de as três lojas serem liberadas para
// fechar (em 3 de 90 noites ainda entrou venda logo após a liberação). Se a noite não terminar de ser
// acompanhada (VMLav fora, servidor reiniciando), sai de manhã, a partir das 6h.
// Previsão: média diária do mês até o dia × dias do mês. Ele testou alternativas para o começo do mês e preferiu esta.

const INTERVALO_MS = 2 * 60e3;
const ESPERA_MS = 10 * 60e3;
const DIA_MS = 864e5;
const SEMANA = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];
const MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const NOMES = { 448: 'Centro', 1761: 'Jardim Simus', 2739: 'Vila Olímpia' };
const reais = (n, casas = 2) => `R$ ${Number(n).toLocaleString('pt-BR', { minimumFractionDigits: casas, maximumFractionDigits: casas })}`;
const diaBr = (d) => new Date(new Date(d).getTime() - 3 * 3600e3).toISOString().slice(0, 10);
const horaBr = (d) => new Date(new Date(d).getTime() - 3 * 3600e3).getUTCHours();

/** `vendas`: do dia 1 até `dia`, cada uma com idLavanderia, hora (Brasília) e pago. */
function montar(vendas, dia) {
  const [ano, mes, d] = dia.split('-').map(Number);
  const diasDoMes = new Date(Date.UTC(ano, mes, 0)).getUTCDate();
  const soma = (f) => Object.keys(NOMES).map((id) => vendas.filter((v) => String(v.idLavanderia) === id && f(v)).reduce((a, v) => a + v.pago, 0));
  const total = (l) => l.reduce((a, b) => a + b, 0);
  const doDia = soma((v) => v.hora.slice(0, 10) === dia);
  const acumulado = soma((v) => v.hora.slice(0, 7) === dia.slice(0, 7) && v.hora.slice(0, 10) <= dia);
  const nomes = Object.values(NOMES);
  const previsto = (x) => Math.round((x / d) * diasDoMes);
  // O total é a soma das linhas mostradas, para a conta fechar na tela
  const totalPrevisto = total(acumulado.map(previsto));
  return [
    `📊 *Fechamento do dia: ${SEMANA[new Date(`${dia}T12:00:00Z`).getUTCDay()]}, ${dia.slice(8)}/${dia.slice(5, 7)}*`, '',
    '*Faturamento do dia*', ...nomes.map((n, i) => `${n}: ${reais(doDia[i])}`), `*Total: ${reais(total(doDia))}*`, '',
    `*Acumulado de ${MESES[mes - 1]} (${d === 1 ? 'dia 1' : `1 a ${d}`})*`, ...nomes.map((n, i) => `${n}: ${reais(acumulado[i])}`), `*Total: ${reais(total(acumulado))}*`, '',
    `*Previsão para ${MESES[mes - 1]}*`, ...nomes.map((n, i) => `${n}: ${reais(previsto(acumulado[i]), 0)} (média de ${reais(acumulado[i] / d)} por dia)`),
    `*Total: ${reais(totalPrevisto, 0)}* (média de ${reais(total(acumulado) / d)} por dia)`, '',
    `_Previsão: média diária do mês até hoje × ${diasDoMes} dias. Vouchers não entram._`,
  ].join('\n');
}

/**
 * `noiteLiberada()`: dia (AAAA-MM-DD) cuja noite já teve as três lojas liberadas, ou null.
 * `carregar()`/`guardar()`: memória permanente do último dia enviado, para um reinício não repetir.
 */
function criarRelatorio({ lerVendas, noiteLiberada, carregar, guardar, enviar, anotarErro = () => {}, log = console }) {
  let ultimo = null;
  let liberou = null; // { dia, em }
  let acusou = null;

  async function rodada(agora = new Date()) {
    if (!ultimo) {
      ultimo = (await carregar()).ultimo || null;
      // Primeira vez no ar: começa pelo dia de hoje, sem mandar o de ontem
      if (!ultimo) { ultimo = diaBr(+agora - (horaBr(agora) < 6 ? 2 : 1) * DIA_MS); await guardar({ ultimo }); }
    }
    const noite = noiteLiberada();
    if (noite && (!liberou || liberou.dia !== noite)) liberou = { dia: noite, em: +agora };
    const ontem = diaBr(+agora - DIA_MS);
    const dia = liberou && liberou.dia > ultimo && agora - liberou.em >= ESPERA_MS ? liberou.dia
      : horaBr(agora) >= 6 && ontem > ultimo ? ontem : null;
    if (!dia) return null;
    const texto = montar(await lerVendas(`${dia.slice(0, 8)}01`, dia), dia);
    await enviar(texto); // falhou: lança, e a próxima rodada tenta de novo
    ultimo = dia;
    try { await guardar({ ultimo }); } catch (err) { anotarErro('relatorio memoria', err); }
    return texto;
  }

  function iniciar() {
    let ocupado = false;
    const tick = async () => {
      if (ocupado) return;
      ocupado = true;
      try { await rodada(); acusou = null; } catch (err) {
        log.error('⚠️  Relatório:', err.message);
        if (acusou !== err.message) { acusou = err.message; anotarErro('relatorio', err); }
      } finally { ocupado = false; }
    };
    setInterval(tick, INTERVALO_MS);
    tick();
  }
  return { rodada, iniciar, ultimo: () => ultimo };
}

module.exports = { criarRelatorio, montar };
