'use strict';

const nodemailer = require('nodemailer');
const {MailError} = require('./mail-core.cjs');

function createSmtpAdapter({makeTransport=options=>nodemailer.createTransport(options)}={}) {
  return {
    async send(credential, message) {
      const options={host:credential.host,port:credential.port,secure:credential.secure,
        auth:{user:credential.user,pass:credential.password},
        requireTLS:credential.secure !== true,tls:{rejectUnauthorized:true},
        connectionTimeout:10000,greetingTimeout:10000,socketTimeout:20000,
        ...(credential.hostName ? {name:credential.hostName} : {})};
      const transport=makeTransport(options);
      try {
        const result=await transport.sendMail(message);
        return {sent:true,messageId:result.messageId || null};
      } catch (error) {
        const code=String(error?.code || 'unknown');
        const definitive=Number.isInteger(error?.responseCode) && error.responseCode>=500 &&
          error.responseCode<600 && /^(MAIL FROM|RCPT TO|DATA)$/i.test(String(error.command || ''));
        throw new MailError(definitive ? 'SMTP_REJECTED' : 'SMTP_ERROR',
          `SMTP operation failed (${/^[A-Z0-9_]{1,30}$/.test(code) ? code : 'unknown'})`);
      } finally {
        transport.close?.();
      }
    },
  };
}

module.exports={createSmtpAdapter};
