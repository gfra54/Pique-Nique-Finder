/**
 * Wrapper générique pour les handlers Express (repris de sogest-api, simplifié) :
 * la valeur renvoyée par le handler est sérialisée en JSON, et toute exception
 * est attrapée puis renvoyée avec le `res.status(...)` posé par le handler
 * (ou celui porté par l'erreur), 500 par défaut.
 *
 * @param {(req: import('express').Request, res: import('express').Response) => Promise<any>} handler
 * @returns {import('express').RequestHandler}
 */
export function handleResponse(handler) {
  return async (req, res, next) => {
    try {
      const result = await handler(req, res);
      if (res.headersSent) return; // le handler a déjà répondu (ex. res.json manuel)
      res.json(result);
    } catch (err) {
      console.error(err);
      const status =
        err.status ||
        err.statusCode ||
        (res.statusCode >= 400 ? res.statusCode : 500);
      res.status(status).json({
        error: status === 500 ? 'Server error' : (err.message || 'Error'),
        message: '' + err,
      });
    }
  };
}
