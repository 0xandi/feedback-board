// Machine drafted, not reviewed by a native speaker. Copy into your app and have it
// reviewed; not part of the package.
// Use: pass `messages: it, locale: "it"` to createBoardClient() or set them on <feedback-board>.
import type { FullMessages } from "feedback-board/client";

const stages = {
  received: "Ricevuta",
  reviewing: "In valutazione",
  planned: "Pianificata",
  in_progress: "In corso",
  done: "Rilasciata",
  closed: "Chiusa",
};

/** Italian messages for feedback-board (example, see the header). */
const it = {
  kinds: { feature: "Richiesta di funzionalità", bug: "Segnalazione di bug" },
  stages: { feature: stages, bug: { ...stages, done: "Corretta" } },
  errors: {
    invalid: ({ field, max }, intl) => {
      const what = field === "title" ? "Il titolo" : field === "body" ? "La descrizione" : "Il testo";
      if (max !== undefined) {
        return intl.plural(max, { one: `${what} può avere al massimo # carattere.`, other: `${what} può avere al massimo # caratteri.` });
      }
      return field === "title" ? "Inserisci un titolo di almeno 3 caratteri." : "Controlla i dati inseriti.";
    },
    limit: ({ limit }) =>
      limit === "openCardsPerUser"
        ? "Hai molte schede aperte. Attendi che alcune vengano risolte."
        : limit === "cardsPerSpacePerDay"
          ? "Questa bacheca ha ricevuto molte schede oggi. Riprova domani."
          : "Hai aggiunto molte schede oggi. Riprova domani.",
    rate: ({ retryAfter }, intl) =>
      retryAfter
        ? intl.plural(retryAfter, {
            one: "Stai votando molto velocemente. Attendi # secondo.",
            other: "Stai votando molto velocemente. Attendi # secondi.",
          })
        : "Stai votando molto velocemente. Attendi un momento.",
    conflict: "Questa scheda non può più essere modificata.",
    not_found: "Questa scheda non esiste più.",
    forbidden: "Non puoi farlo.",
    unauthorized: "Accedi per usare la bacheca.",
    network: "Impossibile raggiungere il server. Controlla la connessione e riprova.",
    server: "Qualcosa è andato storto. Riprova.",
  },
  ui: {
    title: "Feedback",
    intro: "",
    tabs: {
      feature: "Richieste di funzionalità",
      bug: "Segnalazioni di bug",
      changelog: "Novità",
      updated: ({ n }, intl) => intl.plural(n, { one: "# aggiornata", other: "# aggiornate" }),
    },
    loading: "Caricamento",
    retry: "Riprova",
    column: { empty: "Ancora niente", count: ({ n }, intl) => intl.plural(n, { one: "# scheda", other: "# schede" }) },
    closed: ({ n }, intl) => `Chiuse (${intl.number(n)})`,
    new: { feature: "Richiedi una funzionalità", bug: "Segnala un bug" },
    form: {
      title: "Titolo",
      titlePlaceholder: { feature: "Cosa dovrebbe fare l'app?", bug: "Cosa è andato storto?" },
      body: "Dettagli (facoltativo)",
      bodyPlaceholder: {
        feature: "In cosa ti aiuterebbe?",
        bug: "Cosa hai fatto, cosa ti aspettavi e cosa è successo?",
      },
      context: "Il team riceve anche dettagli tecnici, come la pagina in cui ti trovi. Solo il team li vede.",
      share: "Condividi sulla bacheca pubblica",
      submit: "Invia",
      save: "Salva",
      cancel: "Annulla",
    },
    hints: {
      heading: "È già sulla bacheca? Vota invece di aggiungerla di nuovo.",
      found: ({ n }, intl) => intl.plural(n, { one: "# scheda simile", other: "# schede simili" }),
    },
    vote: {
      feature: "Lo voglio",
      bug: "Capita anche a me",
      count: ({ n }, intl) => intl.plural(n, { one: "# voto", other: "# voti" }),
    },
    card: {
      mine: "Tua",
      private: "Solo tu e il team potete vederla",
      unpublished: "Non pubblicata",
      hidden: "Nascosta",
      byTeam: "dal team",
      updated: ({ stage }) => `Passata a ${stage}`,
      by: ({ name }) => `di ${name}`,
      details: "Dettagli",
      edit: "Modifica",
      delete: "Elimina",
      deleteConfirm: "Eliminare questa scheda? L'azione è definitiva.",
      deleteKeep: "Mantieni",
    },
    updates: {
      banner: ({ n }, intl) =>
        intl.plural(n, { one: "# scheda che segui è cambiata", other: "# schede che segui sono cambiate" }),
      markAll: "Segna tutto come visto",
      merged: ({ title }) => (title ? `Ora unita a ${title}` : "Unita a un'altra scheda"),
      unmerged: ({ title }) => (title ? `Non più unita a ${title}` : "Non più unita"),
    },
    merged: { into: ({ title, stage }) => `Unita a ${title} (${stage})` },
    operator: {
      heading: "Azioni del team",
      hide: "Nascondi",
      unhide: "Mostra di nuovo",
      publish: "Pubblica",
      unpublish: "Ritira",
      stage: "Stato",
      merge: "Unisci a",
      mergeFilter: "Cerca una scheda",
      mergeNone: "Non unita",
      context: "Contesto (solo il team)",
    },
    context: {
      title: "Dettagli tecnici",
      remove: ({ label }) => `Rimuovi ${label}`,
      empty: "Nessun dettaglio tecnico allegato.",
      labels: {
        page: "Pagina",
        appVersion: "Versione dell'app",
        browser: "Browser",
        viewport: "Dimensioni dello schermo",
        language: "Lingua",
        error: ({ n }) => `Errore recente ${n}`,
      },
    },
    changelog: {
      empty: "Ancora niente",
      readMore: "Leggi di più",
      sections: { features: "Novità", improvements: "Migliorato", fixes: "Corretto" },
    },
    status: { created: "Scheda aggiunta", saved: "Modifiche salvate", deleted: "Scheda eliminata" },
  },
} satisfies FullMessages;

export default it as FullMessages;
