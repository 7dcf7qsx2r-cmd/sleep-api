import { Hono } from 'hono';
import { getOntologyCatalog } from '../../domain/ontology/catalog.js';
import {
  requireAdminAuth,
  requireAdminPermission,
  type AdminVariables,
} from '../../middleware/adminAuth.js';

export const adminOntologyRoutes = new Hono<{ Variables: AdminVariables }>();

adminOntologyRoutes.get('/catalog', requireAdminAuth, requireAdminPermission('ontology:read'), (c) => {
  return c.json(getOntologyCatalog(), 200, { 'Cache-Control': 'no-store' });
});
