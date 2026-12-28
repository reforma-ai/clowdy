FROM node:24.24.0-slim
RUN apt-get update -qq && apt-get install -y -qq openssh-client openssh-server socat sudo git >/dev/null
RUN mkdir -p /run/sshd && useradd -m -s /bin/bash deploy && useradd -m -s /bin/bash worker && usermod -p '*' deploy && echo 'worker:hunter2' | chpasswd && echo 'worker ALL=(ALL) ALL' > /etc/sudoers.d/w
