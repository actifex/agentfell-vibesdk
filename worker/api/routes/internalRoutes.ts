import { Hono } from 'hono';
import { AppEnv } from '../../types/appenv';
import { InternalController } from '../controllers/internal/controller';
import { adaptController } from '../honoAdapter';
import { AuthConfig, setAuthLevel } from '../../middleware/auth/routeAuth';

export function setupInternalRoutes(app: Hono<AppEnv>): void {
    const internalRouter = new Hono<AppEnv>();

    internalRouter.post('/provision-user', setAuthLevel(AuthConfig.public), adaptController(InternalController, InternalController.provisionUser));
    internalRouter.get('/user-apps', setAuthLevel(AuthConfig.public), adaptController(InternalController, InternalController.getUserApps));
    internalRouter.post('/create-app', setAuthLevel(AuthConfig.public), adaptController(InternalController, InternalController.createApp));

    app.route('/api/internal', internalRouter);
}
