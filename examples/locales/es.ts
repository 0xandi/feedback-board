// Machine drafted, not reviewed by a native speaker. Copy into your app and have it
// reviewed; not part of the package.
// Use: pass `messages: es, locale: "es"` to createBoardClient() or set them on <feedback-board>.
import type { FullMessages } from "feedback-board/client";

const stages = {
  received: "Recibido",
  reviewing: "En revisión",
  planned: "Planificado",
  in_progress: "En curso",
  done: "Publicado",
  closed: "Cerrado",
};

/** Spanish messages for feedback-board (example, see the header). */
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
  ui: {
    title: "Opiniones",
    intro: "",
    tabs: {
      feature: "Solicitudes de funciones",
      bug: "Informes de errores",
      changelog: "Novedades",
      updated: ({ n }, intl) => intl.plural(n, { one: "# actualizada", other: "# actualizadas" }),
    },
    loading: "Cargando",
    retry: "Reintentar",
    column: { empty: "Aún no hay nada", count: ({ n }, intl) => intl.plural(n, { one: "# tarjeta", other: "# tarjetas" }) },
    closed: ({ n }, intl) => `Cerradas (${intl.number(n)})`,
    new: { feature: "Solicitar una función", bug: "Informar de un error" },
    form: {
      title: "Título",
      titlePlaceholder: { feature: "¿Qué debería hacer la aplicación?", bug: "¿Qué ha fallado?" },
      body: "Detalles (opcional)",
      bodyPlaceholder: {
        feature: "¿Para qué te serviría?",
        bug: "¿Qué hiciste, qué esperabas y qué ocurrió?",
      },
      context: "El equipo también recibe datos técnicos, como la página en la que estás. Solo el equipo los ve.",
      share: "Compartir en el tablero público",
      submit: "Enviar",
      save: "Guardar",
      cancel: "Cancelar",
    },
    hints: {
      heading: "¿Ya está en el tablero? Vota en lugar de añadirla otra vez.",
      found: ({ n }, intl) => intl.plural(n, { one: "# tarjeta similar", other: "# tarjetas similares" }),
    },
    vote: {
      feature: "Lo quiero",
      bug: "También me afecta",
      count: ({ n }, intl) => intl.plural(n, { one: "# voto", other: "# votos" }),
    },
    card: {
      mine: "Tuya",
      private: "Solo tú y el equipo podéis verla",
      unpublished: "No publicada",
      hidden: "Oculta",
      byTeam: "del equipo",
      updated: ({ stage }) => `Ahora: ${stage}`,
      by: ({ name }) => `de ${name}`,
      details: "Detalles",
      edit: "Editar",
      delete: "Eliminar",
      deleteConfirm: "¿Eliminar esta tarjeta? No se puede deshacer.",
      deleteKeep: "Conservar",
    },
    updates: {
      banner: ({ n }, intl) =>
        intl.plural(n, { one: "# tarjeta que sigues ha cambiado", other: "# tarjetas que sigues han cambiado" }),
      markAll: "Marcar todo como visto",
      merged: ({ title }) => (title ? `Ahora fusionada con ${title}` : "Fusionada con otra tarjeta"),
      unmerged: ({ title }) => (title ? `Ya no está fusionada con ${title}` : "Ya no está fusionada"),
    },
    merged: { into: ({ title, stage }) => `Fusionada con ${title} (${stage})` },
    operator: {
      heading: "Acciones del equipo",
      hide: "Ocultar",
      unhide: "Mostrar de nuevo",
      publish: "Publicar",
      unpublish: "Retirar",
      stage: "Estado",
      merge: "Fusionar con",
      mergeFilter: "Buscar una tarjeta",
      mergeNone: "Sin fusionar",
      context: "Contexto (solo el equipo)",
    },
    context: {
      title: "Datos técnicos",
      remove: ({ label }) => `Quitar ${label}`,
      empty: "No se adjuntan datos técnicos.",
      labels: {
        page: "Página",
        appVersion: "Versión de la aplicación",
        browser: "Navegador",
        viewport: "Tamaño de pantalla",
        language: "Idioma",
        error: ({ n }) => `Error reciente ${n}`,
      },
    },
    changelog: {
      empty: "Aún no hay nada",
      readMore: "Leer más",
      sections: { features: "Nuevo", improvements: "Mejorado", fixes: "Corregido" },
    },
    status: { created: "Tarjeta añadida", saved: "Cambios guardados", deleted: "Tarjeta eliminada" },
  },
} satisfies FullMessages;

export default es as FullMessages;
