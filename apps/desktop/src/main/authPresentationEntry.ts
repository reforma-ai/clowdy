import { animateAuthPresentation } from '@clowdy/components/AuthPresentation';

const canvas = document.querySelector<HTMLCanvasElement>('.auth-pattern');
if (canvas) animateAuthPresentation(canvas);
