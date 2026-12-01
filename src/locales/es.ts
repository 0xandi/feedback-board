import type { Messages } from "../messages.js";

const stages = {
  received: "Recibido",
  reviewing: "En revisión",
  planned: "Planificado",
  in_progress: "En curso",
  done: "Publicado",
  closed: "Cerrado",
};

/** Spanish: the default export of feedback-board/locales/es. */
const es = {
  kinds: { feature: "Solicitud de función", bug: "Informe de error" },
  stages: { feature: stages, bug: { ...stages, done: "Corregido" } },
  errors: {
    invalid: ({ field, max }, intl) => {
      const what = field === "title" ? "El título" : field === "body" ? "La descripción" : "El texto";
      if (max !== undefined) {
        return intl.plural(max, { one: `${what} puede tener como máximo # carácter.`, other: `${what} puede tener como máximo # caracteres.` });
      }
      return field === "title" ? "Escribe un título de al menos 3 caracteres." : "Revisa los datos introducidos.";
    },
    limit: ({ limit }) =>
      limit === "openCardsPerUser"
        ? "Tienes muchas tarjetas abiertas. Espera a que se resuelvan algunas."
        : limit === "cardsPerSpacePerDay"
          ? "Este tablero ha recibido muchas tarjetas hoy. Inténtalo de nuevo mañana."
          : "Has añadido muchas tarjetas hoy. Inténtalo de nuevo mañana.",
    rate: ({ retryAfter }, intl) =>
      retryAfter
        ? intl.plural(retryAfter, {
            one: "Estás votando muy rápido. Espera # segundo.",
            other: "Estás votando muy rápido. Espera # segundos.",
          })
        : "Estás votando muy rápido. Espera un momento.",
    conflict: "Esta tarjeta ya no se puede modificar.",
    not_found: "Esta tarjeta ya no existe.",
    forbidden: "No puedes hacer esto.",
    unauthorized: "Inicia sesión para usar el tablero.",
    network: "No se pudo conectar con el servidor. Comprueba tu conexión e inténtalo de nuevo.",
    server: "Algo ha fallado. Inténtalo de nuevo.",
  },
} satisfies Messages;

export default es as Messages;
