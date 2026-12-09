# The engine

There is no engine source here, and that is deliberate: the switch is inside the
platform image. `apps/platform` builds Asterisk (with its own bundled pjproject,
because `PJSIP_MAX_PKT_LEN` has to be raised for a browser's WebRTC INVITE to
fit) and installs it beside the Node control plane.

One image, two roles, chosen by `TELNO_ROLE`:

  app     the control plane: Fastify API, the directory, the React UI, AMI
          client, provisioning. Writes the switch configuration on boot.
  engine  Asterisk alone: no database, no secrets, no HTTP. Reads the
          configuration the control plane generated, shares the voicemail and
          fax spool, and holds AMI/SIP/RTP on the host's network.

What that buys is the split the console already assumes: Start, Stop and Restart
on the engine page replace `telno-engine` without taking the API, the directory
or the web console down with it.

The pieces:

  apps/platform/docker/supervisord.engine.conf   the engine's own supervisor
  apps/platform/docker/supervisord.app.conf      the control plane's
  apps/platform/docker/asterisk/                 the shipped config templates
  apps/platform/src/telephony/provision.js       generates the real config
  docker-compose.yml                             telno-engine service

Both containers run `telno:${TELNO_IMAGE}` — there is no second image to keep in
step with the first, which is the whole point of keeping them in one project.
