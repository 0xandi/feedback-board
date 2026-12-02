// Machine drafted, not reviewed by a native speaker. Copy into your app and have it
// reviewed; not part of the package.
// Use: pass `messages: fr, locale: "fr"` to createBoardClient() or set them on <feedback-board>.
import type { FullMessages } from "feedback-board/client";

const stages = {
  received: "Reçue",
  reviewing: "En examen",
  planned: "Prévue",
  in_progress: "En cours",
  done: "Livrée",
  closed: "Fermée",
};

/** French messages for feedback-board (example, see the header). */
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
  ui: {
    title: "Avis",
    intro: "",
    tabs: {
      feature: "Demandes de fonctionnalités",
      bug: "Signalements de bugs",
      changelog: "Nouveautés",
      updated: ({ n }, intl) => intl.plural(n, { one: "# mise à jour", other: "# mises à jour" }),
    },
    loading: "Chargement",
    retry: "Réessayer",
    column: { empty: "Rien pour l'instant", count: ({ n }, intl) => intl.plural(n, { one: "# carte", other: "# cartes" }) },
    closed: ({ n }, intl) => `Fermées (${intl.number(n)})`,
    new: { feature: "Demander une fonctionnalité", bug: "Signaler un bug" },
    form: {
      title: "Titre",
      titlePlaceholder: { feature: "Que devrait faire l'application ?", bug: "Qu'est-ce qui n'a pas marché ?" },
      body: "Détails (facultatif)",
      bodyPlaceholder: {
        feature: "En quoi cela vous aiderait-il ?",
        bug: "Qu'avez-vous fait, qu'attendiez-vous et que s'est-il passé ?",
      },
      context: "L'équipe reçoit aussi des détails techniques, comme la page où vous êtes. Seule l'équipe les voit.",
      share: "Partager sur le tableau public",
      submit: "Envoyer",
      save: "Enregistrer",
      cancel: "Annuler",
    },
    hints: {
      heading: "Déjà sur le tableau ? Votez au lieu de l'ajouter à nouveau.",
      found: ({ n }, intl) => intl.plural(n, { one: "# carte similaire", other: "# cartes similaires" }),
    },
    vote: {
      feature: "Je le veux",
      bug: "Ça me concerne aussi",
      count: ({ n }, intl) => intl.plural(n, { one: "# vote", other: "# votes" }),
    },
    card: {
      mine: "La vôtre",
      private: "Seuls vous et l'équipe pouvez la voir",
      unpublished: "Non publiée",
      hidden: "Masquée",
      byTeam: "par l'équipe",
      updated: ({ stage }) => `Passée à ${stage}`,
      by: ({ name }) => `par ${name}`,
      details: "Détails",
      edit: "Modifier",
      delete: "Supprimer",
      deleteConfirm: "Supprimer cette carte ? C'est définitif.",
      deleteKeep: "Garder",
    },
    updates: {
      banner: ({ n }, intl) =>
        intl.plural(n, { one: "# carte que vous suivez a changé", other: "# cartes que vous suivez ont changé" }),
      markAll: "Tout marquer comme vu",
      merged: ({ title }) => (title ? `Désormais fusionnée avec ${title}` : "Fusionnée avec une autre carte"),
      unmerged: ({ title }) => (title ? `N'est plus fusionnée avec ${title}` : "N'est plus fusionnée"),
    },
    merged: { into: ({ title, stage }) => `Fusionnée avec ${title} (${stage})` },
    operator: {
      heading: "Actions de l'équipe",
      hide: "Masquer",
      unhide: "Réafficher",
      publish: "Publier",
      unpublish: "Dépublier",
      stage: "Étape",
      merge: "Fusionner avec",
      mergeFilter: "Chercher une carte",
      mergeNone: "Non fusionnée",
      context: "Contexte (équipe uniquement)",
    },
    context: {
      title: "Détails techniques",
      remove: ({ label }) => `Retirer ${label}`,
      empty: "Aucun détail technique joint.",
      labels: {
        page: "Page",
        appVersion: "Version de l'application",
        browser: "Navigateur",
        viewport: "Taille d'écran",
        language: "Langue",
        error: ({ n }) => `Erreur récente ${n}`,
      },
    },
    changelog: {
      empty: "Rien pour l'instant",
      readMore: "Lire la suite",
      sections: { features: "Nouveau", improvements: "Amélioré", fixes: "Corrigé" },
    },
    status: { created: "Carte ajoutée", saved: "Modifications enregistrées", deleted: "Carte supprimée" },
  },
} satisfies FullMessages;

export default fr as FullMessages;
