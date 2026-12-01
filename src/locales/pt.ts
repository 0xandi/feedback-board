import type { Messages } from "../messages.js";

const stages = {
  received: "Recebido",
  reviewing: "Em análise",
  planned: "Planeado",
  in_progress: "Em curso",
  done: "Lançado",
  closed: "Fechado",
};

/** Portuguese: the default export of feedback-board/locales/pt. */
const pt = {
  kinds: { feature: "Pedido de funcionalidade", bug: "Relatório de erro" },
  stages: { feature: stages, bug: { ...stages, done: "Corrigido" } },
  errors: {
    invalid: ({ field, max }, intl) => {
      const what = field === "title" ? "O título" : field === "body" ? "A descrição" : "O texto";
      if (max !== undefined) {
        return intl.plural(max, { one: `${what} pode ter no máximo # carácter.`, other: `${what} pode ter no máximo # caracteres.` });
      }
      return field === "title" ? "Escreva um título com pelo menos 3 caracteres." : "Verifique os dados introduzidos.";
    },
    limit: ({ limit }) =>
      limit === "openCardsPerUser"
        ? "Tem muitos cartões abertos. Aguarde até que alguns sejam resolvidos."
        : limit === "cardsPerSpacePerDay"
          ? "Este quadro recebeu muitos cartões hoje. Tente novamente amanhã."
          : "Adicionou muitos cartões hoje. Tente novamente amanhã.",
    rate: ({ retryAfter }, intl) =>
      retryAfter
        ? intl.plural(retryAfter, {
            one: "Está a votar muito depressa. Aguarde # segundo.",
            other: "Está a votar muito depressa. Aguarde # segundos.",
          })
        : "Está a votar muito depressa. Aguarde um momento.",
    conflict: "Este cartão já não pode ser alterado.",
    not_found: "Este cartão já não existe.",
    forbidden: "Não pode fazer isto.",
    unauthorized: "Inicie sessão para usar o quadro.",
    network: "Não foi possível contactar o servidor. Verifique a ligação e tente novamente.",
    server: "Algo correu mal. Tente novamente.",
  },
} satisfies Messages;

export default pt as Messages;
