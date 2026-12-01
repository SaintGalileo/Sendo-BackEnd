import { Router } from 'express';
import { SearchController } from './search.controller';
import { authMiddleware } from '../../common/middleware/auth.middleware';

const router = Router();
const searchController = new SearchController();

router.use(authMiddleware);

// Discovery search (Authenticated)
router.get('/', searchController.unifiedSearch);

export default router;
