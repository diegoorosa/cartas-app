// Adaptador de compatibilidade: converte um handler no estilo Netlify
//   handler(event) -> { statusCode, headers, body }
// para o formato de função serverless da Vercel:
//   (req, res) -> res.status(...).send(...)
//
// Isso permite manter as funções no formato Netlify (event/statusCode)
// e ainda rodar na Vercel, que espera (req, res).
'use strict';

module.exports = function toVercel(netlifyHandler) {
  return async function vercelHandler(req, res) {
    try {
      const event = {
        httpMethod: req.method,
        headers: req.headers || {},
        // req.body na Vercel já vem parseado quando é JSON; o handler da
        // Netlify espera string, então re-serializamos se necessário.
        body:
          typeof req.body === 'string'
            ? req.body
            : req.body == null
            ? ''
            : JSON.stringify(req.body),
        queryStringParameters: req.query || {},
        path: req.url || '',
      };

      const result = (await netlifyHandler(event)) || {};
      const status = result.statusCode || 200;

      res.status(status);

      if (result.headers && typeof result.headers === 'object') {
        for (const [k, v] of Object.entries(result.headers)) {
          if (v != null) res.setHeader(k, v);
        }
      }

      if (result.body != null) {
        // res.send trata strings; Buffers também são aceitos.
        res.send(result.body);
      } else {
        res.end();
      }
    } catch (err) {
      console.error('[vercel-adapter] erro não tratado:', err);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Erro interno no servidor' });
      } else {
        res.end();
      }
    }
  };
};
