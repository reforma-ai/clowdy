# A throwaway Linux host for checking the remote daemon: systemd as PID 1, sshd, and the tools a daemon host has.
# Not for production: the account `clowdy` has no password and accepts the one public key `build` bakes in.
FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
    && apt-get install -y --no-install-recommends systemd systemd-sysv dbus dbus-user-session libpam-systemd openssh-server sudo ca-certificates curl git unzip xz-utils tar procps iproute2 less \
    && rm -rf /var/lib/apt/lists/* \
    && systemctl enable ssh \
    && systemctl mask getty@tty1.service console-getty.service

ARG PUBKEY
RUN useradd --create-home --shell /bin/bash clowdy \
    && passwd -l clowdy \
    && mkdir -p /home/clowdy/.ssh \
    && echo "$PUBKEY" > /home/clowdy/.ssh/authorized_keys \
    && chmod 700 /home/clowdy/.ssh && chmod 600 /home/clowdy/.ssh/authorized_keys \
    && chown -R clowdy:clowdy /home/clowdy/.ssh

# sshd settings: keys only.
RUN printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin no\nAllowUsers clowdy\n' > /etc/ssh/sshd_config.d/clowdy.conf

STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
