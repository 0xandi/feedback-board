// Machine drafted, not reviewed by a native speaker. Copy into your app and have it
// reviewed; not part of the package.
// Use: pass `messages: pt, locale: "pt"` to createBoardClient() or set them on <feedback-board>.
import type { FullMessages } from "feedback-board/client";

const stages = {
  received: "Recebido",
  reviewing: "Em análise",
  planned: "Planeado",
  in_progress: "Em curso",
  done: "Lançado",
  closed: "Fechado",
};

/** Portuguese messages for feedback-board (example, see the header). */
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
  ui: {
    title: "Opiniões",
    intro: "",
    tabs: {
      feature: "Pedidos de funcionalidades",
      bug: "Relatórios de erros",
      changelog: "Novidades",
      updated: ({ n }, intl) => intl.plural(n, { one: "# atualizado", other: "# atualizados" }),
    },
    loading: "A carregar",
    retry: "Tentar novamente",
    column: { empty: "Ainda não há nada", count: ({ n }, intl) => intl.plural(n, { one: "# cartão", other: "# cartões" }) },
    closed: ({ n }, intl) => `Fechados (${intl.number(n)})`,
    new: { feature: "Pedir uma funcionalidade", bug: "Comunicar um erro" },
    form: {
      title: "Título",
      titlePlaceholder: { feature: "O que deveria a aplicação fazer?", bug: "O que correu mal?" },
      body: "Detalhes (opcional)",
      bodyPlaceholder: {
        feature: "Em que é que isto o ajudaria?",
        bug: "O que fez, o que esperava e o que aconteceu?",
      },
      context: "A equipa recebe também dados técnicos, como a página onde está. Só a equipa os vê.",
      share: "Partilhar no quadro público",
      submit: "Enviar",
      save: "Guardar",
      cancel: "Cancelar",
    },
    hints: {
      heading: "Já está no quadro? Vote em vez de o adicionar outra vez.",
      found: ({ n }, intl) => intl.plural(n, { one: "# cartão semelhante", other: "# cartões semelhantes" }),
    },
    vote: {
      feature: "Quero isto",
      bug: "Também me afeta",
      count: ({ n }, intl) => intl.plural(n, { one: "# voto", other: "# votos" }),
    },
    card: {
      mine: "Seu",
      private: "Só o próprio e a equipa podem ver isto",
      unpublished: "Não publicado",
      hidden: "Oculto",
      byTeam: "pela equipa",
      updated: ({ stage }) => `Passou a ${stage}`,
      by: ({ name }) => `por ${name}`,
      details: "Detalhes",
      edit: "Editar",
      delete: "Eliminar",
      deleteConfirm: "Eliminar este cartão? Não é possível anular.",
      deleteKeep: "Manter",
    },
    updates: {
      banner: ({ n }, intl) =>
        intl.plural(n, { one: "# cartão que segue mudou", other: "# cartões que segue mudaram" }),
      markAll: "Marcar tudo como visto",
      merged: ({ title }) => (title ? `Agora fundido com ${title}` : "Fundido com outro cartão"),
      unmerged: ({ title }) => (title ? `Já não está fundido com ${title}` : "Já não está fundido"),
    },
    merged: { into: ({ title, stage }) => `Fundido com ${title} (${stage})` },
    operator: {
      heading: "Ações da equipa",
      hide: "Ocultar",
      unhide: "Mostrar de novo",
      publish: "Publicar",
      unpublish: "Despublicar",
      stage: "Estado",
      merge: "Fundir com",
      mergeFilter: "Procurar um cartão",
      mergeNone: "Não fundido",
      context: "Contexto (só a equipa)",
    },
    context: {
      title: "Dados técnicos",
      remove: ({ label }) => `Remover ${label}`,
      empty: "Nenhum dado técnico anexado.",
      labels: {
        page: "Página",
        appVersion: "Versão da aplicação",
        browser: "Navegador",
        viewport: "Tamanho do ecrã",
        language: "Idioma",
        error: ({ n }) => `Erro recente ${n}`,
      },
    },
    changelog: {
      empty: "Ainda não há nada",
      readMore: "Ler mais",
      sections: { features: "Novo", improvements: "Melhorado", fixes: "Corrigido" },
    },
    status: { created: "Cartão adicionado", saved: "Alterações guardadas", deleted: "Cartão eliminado" },
  },
} satisfies FullMessages;

export default pt as FullMessages;
