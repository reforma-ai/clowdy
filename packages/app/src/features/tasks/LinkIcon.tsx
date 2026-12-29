import { Link, MergeInto } from '@clowdy/icons/14';
import { Github, Gitlab } from '@clowdy/icons/logo';
import { parsePullRequestUrl } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';

import { linkMark } from '../../stream/markdown/linkMark';
import { SiteIcon } from '../browser/SiteIcon';

/** No other service has such an address. */
const GITLAB_PIPELINE = /^https:\/\/[^?#]+\/-\/pipelines\/\d+/;

/**
 * The icon of a link's row: the logo of a service the app knows or of the forge a pull request or a pipeline is on (GitLab of one's own server included), else the icon the site showed when it was opened
 * in the browser here, as the links of the launch files have it, else a mark of what the link is. Nothing is asked of the site.
 */
export const LinkIcon = observer(function LinkIcon({
    href,
    isPullRequest,
}: {
    /** The address, or nothing for one that is not safe to open. */
    href?: string;
    isPullRequest: boolean;
}) {
    const service = href ? linkMark(href) : undefined;

    if (service) return <service.Mark size={14} aria-hidden="true" data-service={service.name} />;

    const forge = !href
        ? undefined
        : isPullRequest
          ? parsePullRequestUrl(href)?.provider
          : GITLAB_PIPELINE.test(href)
            ? 'gitlab'
            : undefined;

    if (forge) {
        const Forge = forge === 'gitlab' ? Gitlab : Github;

        return <Forge size={14} aria-hidden="true" data-service={forge === 'gitlab' ? 'GitLab' : 'GitHub'} />;
    }

    const Fallback = isPullRequest ? MergeInto : Link;

    return <SiteIcon url={href} fallback={<Fallback aria-hidden="true" />} />;
});
