import type { Messages } from "../messages.js";

const stages = {
  received: "Ricevuta",
  reviewing: "In valutazione",
  planned: "Pianificata",
  in_progress: "In corso",
  done: "Rilasciata",
  closed: "Chiusa",
};

/** Italian: the default export of feedback-board/locales/it. */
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
} satisfies Messages;

export default it as Messages;
