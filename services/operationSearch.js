// ===================================================
// FILE: /mes_swagger/services/operationSearch.js
// Keyword search over the MES operations, in English
// or Portuguese, with MES synonyms.
// ===================================================

// Weight of a match, by where the word was found
const TAG_WEIGHT = 4;
const NAME_WEIGHT = 3;
const SUMMARY_WEIGHT = 1;

const STOP_WORDS = new Set([
  // English
  "a", "an", "and", "at", "by", "for", "from", "in", "is", "of", "on", "or", "the", "to", "with",
  // Portuguese
  "as", "com", "da", "das", "de", "do", "dos", "e", "em", "na", "nas", "no", "nos", "o", "os",
  "para", "pela", "pelo", "por", "que", "um", "uma"
]);

// Multi-word terms, replaced before the query is split into words
const PHRASES = [
  [/\bordens? de compras?\b/g, " po "],
  [/\bpurchase orders?\b/g, " po "],
  [/\bordens? de (producao|servico|fabricacao|trabalho)\b/g, " wo "],
  [/\bwork orders?\b/g, " wo "],
  [/\bdata ?logs?\b/g, " datalog "]
];

// Query word → words used by the MES API
const SYNONYM_GROUPS = [
  [["downtime", "parada", "paradas", "parado", "stop", "stopped", "stoppage", "utilizacao", "disponibilidade", "availability"], ["util", "utilization"]],
  [["eficiencia", "efficiency"], ["oee"]],
  [["ordem", "ordens", "op"], ["wo"]],
  [["producao", "produzir", "produzido", "produced"], ["production"]],
  [["tarefa", "tarefas"], ["job"]],
  [["operacao", "operacoes"], ["oper", "operation"]],
  [["lote", "lotes"], ["lot"]],
  [["sublote", "sublotes"], ["sublot"]],
  [["estoque", "inventario", "stock"], ["inventory"]],
  [["material", "materiais", "produto", "produtos", "peca", "pecas", "product", "part"], ["item"]],
  [["qualidade", "quality"], ["qm", "sample", "spec", "characteristic", "result"]],
  [["amostra", "amostras"], ["sample"]],
  [["resultado", "resultados", "medicao", "medicoes", "medida", "measurement"], ["result"]],
  [["especificacao", "especificacoes"], ["spec", "specification"]],
  [["caracteristica", "caracteristicas"], ["characteristic", "char"]],
  [["maquina", "maquinas", "equipamento", "equipamentos", "recurso", "machine", "equipment", "resource"], ["entity"]],
  [["linha", "linhas"], ["line"]],
  [["planta", "fabrica", "plant", "factory"], ["site"]],
  [["usuario", "usuarios", "operador", "operator"], ["user", "username"]],
  [["grupo", "grupos"], ["group"]],
  [["motivo", "motivos", "razao"], ["reason", "cause"]],
  [["causa", "causas"], ["cause"]],
  [["consumo", "consumir", "consumed", "consume"], ["consumption"]],
  [["refugo", "sucata", "descarte", "perda", "waste"], ["scrap"]],
  [["mover", "movimentar", "transferir", "transferencia"], ["move", "transfer"]],
  [["iniciar", "inicio", "comecar", "begin"], ["start"]],
  [["pausar", "pausa", "suspender"], ["pause"]],
  [["encerrar", "finalizar", "terminar", "fim", "finish", "complete"], ["end"]],
  [["liberar"], ["release"]],
  [["cancelar"], ["cancel"]],
  [["dividir"], ["split"]],
  [["criar", "adicionar", "inserir", "incluir", "cadastrar", "create", "new", "insert"], ["add"]],
  [["lancar", "registrar", "apontar", "gravar"], ["add"]],
  [["apagar", "excluir", "deletar", "remover", "remove"], ["delete"]],
  [["atualizar", "alterar", "editar", "modificar", "change", "edit", "modify"], ["update"]],
  [["listar", "buscar", "consultar", "obter", "ler", "list", "read", "fetch", "find", "show"], ["get"]],
  [["atributo", "atributos", "attribute"], ["attr"]],
  [["fila"], ["queue"]],
  [["grafico", "graficos", "carta", "cartas", "spc"], ["chart"]],
  [["controle"], ["control"]],
  [["pedido", "pedidos", "compra", "compras"], ["po", "purchase"]],
  [["coleta", "coletas"], ["datalog"]],
  [["transacao"], ["transaction"]],
  [["estado", "situacao"], ["state", "status"]],
  [["quantidade", "quantidades"], ["quantity", "quantities"]],
  [["reduzir", "baixar"], ["reduce"]],
  [["acesso", "permissao", "permissoes", "permission"], ["access"]],
  [["regra", "regras"], ["rule"]],
  [["frequencia"], ["freq", "frequency"]],
  [["plano", "planos"], ["plan"]],
  [["evento", "eventos"], ["event"]],
  [["historico"], ["history"]],
  [["duracao"], ["duration"]],
  [["contagem", "contagens"], ["counts"]],
  // Abbreviations used in operation names
  [["utilization"], ["util"]],
  [["frequency"], ["freq"]],
  [["characteristic"], ["char"]],
  [["operation"], ["oper"]],
  [["specification"], ["spec"]],
  [["group"], ["grp"]],
  [["entity"], ["ent"]],
  [["workorder"], ["wo"]]
];

const SYNONYMS = new Map();
for (const [words, apiWords] of SYNONYM_GROUPS) {
  for (const word of words) SYNONYMS.set(word, apiWords);
}

// Lower case, without accents: "Produção" → "producao"
function normalize(text) {
  return String(text)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function splitWords(text) {
  return normalize(text).split(/[^a-z0-9]+/).filter(Boolean);
}

// "V3_WOAttr_GetByWoID" → ["wo", "attr", "get", "by", "wo", "id"]
function splitIdentifier(identifier) {
  const spaced = identifier
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
  return splitWords(spaced).filter((word) => word !== "v3");
}

// Plural and past forms: "jobs" → "job", "entities" → "entity", "paused" → "pause"
function stems(word) {
  const forms = [word];
  if (word.length > 4 && word.endsWith("ies")) forms.push(word.slice(0, -3) + "y");
  if (word.length > 3 && word.endsWith("s")) forms.push(word.slice(0, -1));
  if (word.length > 4 && word.endsWith("es")) forms.push(word.slice(0, -2));
  if (word.length > 4 && word.endsWith("ed")) forms.push(word.slice(0, -1), word.slice(0, -2));
  return forms;
}

// Word → weight, for one operation. Plural forms are indexed too.
function indexOperation(operation) {
  const words = new Map();
  const add = (word, weight) => {
    for (const form of stems(word)) {
      if (weight > (words.get(form) || 0)) words.set(form, weight);
    }
  };

  // The operation's tag names what it works on: "V3_WOAttr" → "wo", "attr"
  for (const tag of operation.tags) {
    for (const word of splitIdentifier(tag)) add(word, TAG_WEIGHT);
    // The tag as one word too, so "datalog" or "iteminventory" match
    add(normalize(tag.replace(/^V3_/i, "")), TAG_WEIGHT);
  }
  for (const word of splitIdentifier(operation.name)) add(word, NAME_WEIGHT);
  for (const word of splitWords(operation.description)) add(word, SUMMARY_WEIGHT);

  return words;
}

// Query word → the words it can match: itself, its plural forms and its
// synonyms, then the synonyms of those ("maquina" → "entity" → "ent")
function expand(queryWord) {
  const candidates = new Set(stems(queryWord));
  for (let level = 0; level < 2; level++) {
    for (const word of [...candidates]) {
      for (const synonym of SYNONYMS.get(word) || []) candidates.add(synonym);
    }
  }
  return candidates;
}

function matches(candidate, word) {
  // A query word of 3+ letters also matches longer words: "invent" → "inventory"
  return word === candidate || (candidate.length >= 3 && word.startsWith(candidate));
}

// Best score of one query word in an operation, 0 if absent.
// Rare words count more than words found in many operations.
function matchScore(candidates, index, rarity) {
  let best = 0;

  for (const candidate of candidates) {
    for (const [word, weight] of index) {
      if (matches(candidate, word)) best = Math.max(best, weight * rarity(word));
    }
  }
  return best;
}

// Share of the tag's words the query names: for "lot", V3_Lot (1) comes
// before V3_LotAttr (0.5); for "sample frequency", V3_SampleFreq (1)
// before V3_SamplePlanFreqLink (0.5)
function tagCoverage(tagWords, queryWords) {
  if (!tagWords.length) return 0;

  let named = 0;
  for (const tagWord of tagWords) {
    const forms = stems(tagWord);
    const found = queryWords.some((candidates) =>
      [...candidates].some((candidate) => forms.some((form) => matches(candidate, form)))
    );
    if (found) named++;
  }
  return named / tagWords.length;
}

function parseQuery(query) {
  let text = normalize(query);
  for (const [pattern, replacement] of PHRASES) text = text.replace(pattern, replacement);
  return [...new Set(splitWords(text))].filter((word) => !STOP_WORDS.has(word));
}

export function createOperationSearch(operations) {
  const indexed = Object.values(operations).map((operation) => ({
    operation,
    index: indexOperation(operation),
    tagWords: operation.tags.flatMap(splitIdentifier).filter((word) => !STOP_WORDS.has(word))
  }));

  // Number of operations each word appears in
  const counts = new Map();
  for (const { index } of indexed) {
    for (const word of index.keys()) counts.set(word, (counts.get(word) || 0) + 1);
  }
  const rarity = (word) => Math.log(1 + indexed.length / (counts.get(word) || 1));

  return function search({ query = "", method, access, limit = 25 } = {}) {
    const words = parseQuery(query).map(expand);
    const wantedMethod = method ? String(method).toUpperCase() : null;
    const wantedAccess = access ? String(access).toLowerCase() : null;
    const results = [];

    indexed.forEach(({ operation, index, tagWords }, position) => {
      if (wantedMethod && operation.method !== wantedMethod) return;
      if (wantedAccess && operation.access !== wantedAccess) return;

      let matched = 0;
      let score = 0;
      for (const word of words) {
        const wordScore = matchScore(word, index, rarity);
        if (wordScore) {
          matched++;
          score += wordScore;
        }
      }
      if (words.length && matched === 0) return;

      const coverage = words.length ? tagCoverage(tagWords, words) : 0;
      results.push({ operation, matched, coverage, score, position });
    });

    // Most query words first, then the operations whose tag the query names
    // best, then the strongest matches, then Swagger order
    results.sort(
      (a, b) =>
        b.matched - a.matched ||
        b.coverage - a.coverage ||
        b.score - a.score ||
        a.position - b.position
    );

    return {
      total: results.length,
      matches: results.slice(0, Math.max(1, Number(limit) || 25)).map(({ operation }) => operation)
    };
  };
}
