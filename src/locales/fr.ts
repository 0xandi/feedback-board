import type { Messages } from "../messages.js";

const stages = {
  received: "Reçue",
  reviewing: "En examen",
  planned: "Prévue",
  in_progress: "En cours",
  done: "Livrée",
  closed: "Fermée",
};

/** French: the default export of feedback-board/locales/fr. */
const fr = {
  kinds: { feature: "Demande de fonctionnalité", bug: "Signalement de bug" },
  stages: { feature: stages, bug: { ...stages, done: "Corrigée" } },
  errors: {
    invalid: ({ field, max }, intl) => {
      const what = field === "title" ? "Le titre" : field === "body" ? "La description" : "Le texte";
      if (max !== undefined) {
        return intl.plural(max, { one: `${what} peut contenir au plus # caractère.`, other: `${what} peut contenir au plus # caractères.` });
      }
      return field === "title" ? "Saisissez un titre d'au moins 3 caractères." : "Vérifiez votre saisie.";
    },
    limit: ({ limit }) =>
      limit === "openCardsPerUser"
        ? "Vous avez beaucoup de cartes ouvertes. Attendez que certaines soient traitées."
        : limit === "cardsPerSpacePerDay"
          ? "Ce tableau a reçu beaucoup de cartes aujourd'hui. Réessayez demain."
          : "Vous avez ajouté beaucoup de cartes aujourd'hui. Réessayez demain.",
    rate: ({ retryAfter }, intl) =>
      retryAfter
        ? intl.plural(retryAfter, {
            one: "Vous votez très vite. Attendez # seconde.",
            other: "Vous votez très vite. Attendez # secondes.",
          })
        : "Vous votez très vite. Attendez un instant.",
    conflict: "Cette carte ne peut plus être modifiée.",
    not_found: "Cette carte n'existe plus.",
    forbidden: "Vous ne pouvez pas faire cela.",
    unauthorized: "Connectez-vous pour utiliser le tableau.",
    network: "Impossible de joindre le serveur. Vérifiez votre connexion et réessayez.",
    server: "Une erreur s'est produite. Réessayez.",
  },
} satisfies Messages;

export default fr as Messages;
