export const PRODUCTION_RENDER_SERVICE_NAME = 'shweta-studio-production-api';
export const STAGING_CHECKOUT_FIXTURE_RENDER_SERVICE_NAME = 'shweta-studio-checkout-fixture-api';
export const VERIFIED_STAGING_SERVICE_NAMES = Object.freeze([
  'shweta-studio-integration-api',
  'shweta-studio-staging-api',
  'shweta-studio-staging-verification',
  STAGING_CHECKOUT_FIXTURE_RENDER_SERVICE_NAME
]);
const stagingNames = new Set(VERIFIED_STAGING_SERVICE_NAMES);
function invalid(reason) {
  throw new Error('Deployment environment configuration is invalid: ' + reason + '.');
}
export function resolveDeploymentEnvironment(env = process.env) {
  const nodeEnv = (env.NODE_ENV || 'development').trim();
  const deploymentEnv = (env.SHWETA_DEPLOYMENT_ENV || '').trim();
  const onRender = env.RENDER === 'true';
  const serviceName = typeof env.RENDER_SERVICE_NAME === 'string' ? env.RENDER_SERVICE_NAME.trim() : '';
  if (deploymentEnv && !['production', 'staging'].includes(deploymentEnv)) {
    invalid('SHWETA_DEPLOYMENT_ENV must be production or staging');
  }
  if (onRender) {
    if (!serviceName) invalid('RENDER_SERVICE_NAME is required on Render');
    if (serviceName === PRODUCTION_RENDER_SERVICE_NAME) {
      if (nodeEnv !== 'production' || deploymentEnv !== 'production') {
        invalid('the production Render service requires NODE_ENV=production and SHWETA_DEPLOYMENT_ENV=production');
      }
      return 'production';
    }
    if (stagingNames.has(serviceName)) {
      if (nodeEnv !== 'production') invalid('verified staging and integration services require NODE_ENV=production');
      if (deploymentEnv && deploymentEnv !== 'staging') invalid('staging Render service identity conflicts with SHWETA_DEPLOYMENT_ENV');
      return 'staging';
    }
    invalid('RENDER_SERVICE_NAME is not a verified Shweta Studio production, staging, or integration service');
  }
  if (serviceName) invalid('RENDER_SERVICE_NAME is present while RENDER is not true');
  if (deploymentEnv === 'production') {
    if (nodeEnv !== 'production') invalid('SHWETA_DEPLOYMENT_ENV=production requires NODE_ENV=production');
    return 'production';
  }
  if (deploymentEnv === 'staging') invalid('staging requires a verified Render service identity');
  if (nodeEnv === 'production') {
    invalid('NODE_ENV=production requires production identity or a verified staging/integration Render identity');
  }
  return 'development';
}