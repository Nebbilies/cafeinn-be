import {z} from 'zod';
import {createInvitation,invitationDtoSchema,invitationId,listInvitations,programId,responseBearer,withdrawInvitation} from '../modules/event-invitations/event-invitations.schema.ts';

const staff=[{staffCookie:[]}];
const json=(schema:unknown)=>({'application/json':{schema}});
const input=(schema:z.ZodType)=>z.toJSONSchema(schema,{target:'openapi-3.0',io:'input'});
const output=(schema:z.ZodType)=>z.toJSONSchema(schema,{target:'openapi-3.0',io:'output'});
const errorSchema={type:'object',required:['error'],properties:{error:{type:'object',required:['code','message'],properties:{code:{type:'string'},message:{type:'string',minLength:1}}}}};
const commonErrors={
  '400':{description:'Invalid input',content:json(errorSchema)},
  '401':{description:'An active staff session is required',content:json(errorSchema)},
  '403':{description:'Permission or origin rejected',content:json(errorSchema)},
  '404':{description:'Program or invitation not found',content:json(errorSchema)},
  '409':{description:'A conflicting invitation or state prevents the operation',content:json(errorSchema)},
  '422':{description:'The artist or interval is not eligible',content:json(errorSchema)},
};
const programParam={name:'programId',in:'path',required:true,schema:input(programId)};
const invitationParam={name:'invitationId',in:'path',required:true,schema:input(invitationId)};
const staffBody=(schema:z.ZodType)=>({required:true,content:json(input(schema))});
const staffSuccess=(schema:z.ZodType,description:string,status='200')=>({[status]:{description,content:json(output(schema))},...commonErrors});
const invitationResponse={
  tags:['Event invitations'],operationId:'respondToArtistInvitation',summary:'Record an artist response from its email link',
  description:'A valid first GET records the selected response immediately. Repeated visits through either valid link show the first recorded decision. HEAD is explicitly read-only.',
  parameters:[invitationParam,{name:'choice',in:'path',required:true,schema:{type:'string',enum:['accept','decline']}},{name:'token',in:'query',required:true,schema:input(responseBearer)}],
  responses:{
    '200':{description:'Safe HTML confirmation page',content:{'text/html':{schema:{type:'string'}}}},
    '400':{description:'Malformed link; no invitation change',content:{'text/html':{schema:{type:'string'}}}},
    '404':{description:'Invalid link; no invitation change',content:{'text/html':{schema:{type:'string'}}}},
    '409':{description:'The artist has a conflicting confirmed commitment; invitation remains pending',content:{'text/html':{schema:{type:'string'}}}},
    '410':{description:'Expired, withdrawn, inactive, or cancelled invitation; no response write',content:{'text/html':{schema:{type:'string'}}}},
    '429':{description:'Link visit rate limit reached',content:{'text/html':{schema:{type:'string'}}}},
    '500':{description:'Safe generic result; no internal details',content:{'text/html':{schema:{type:'string'}}}},
  },
};

export const eventInvitationPaths={
  '/api/v1/programs/{programId}/invitations':{
    get:{tags:['Event invitations'],operationId:'listProgramInvitations',summary:'List program invitations',security:staff,parameters:[programParam,...Object.entries(input(listInvitations).properties??{}).map(([name,schema])=>({name,in:'query',required:false,schema}))],responses:staffSuccess(z.object({items:z.array(invitationDtoSchema),pagination:z.object({page:z.number().int().positive(),pageSize:z.number().int().min(1).max(50),totalItems:z.number().int().nonnegative(),totalPages:z.number().int().nonnegative()})}), 'Paginated invitations')},
    post:{tags:['Event invitations'],operationId:'createProgramInvitation',summary:'Invite an artist',security:staff,parameters:[programParam],requestBody:staffBody(createInvitation),responses:staffSuccess(invitationDtoSchema,'Invitation committed and delivery attempted','201')},
  },
  '/api/v1/programs/{programId}/invitations/{invitationId}':{
    get:{tags:['Event invitations'],operationId:'getProgramInvitation',summary:'Get invitation and delivery status',security:staff,parameters:[programParam,invitationParam],responses:staffSuccess(invitationDtoSchema,'Invitation detail')},
  },
  '/api/v1/programs/{programId}/invitations/{invitationId}/withdraw':{
    post:{tags:['Event invitations'],operationId:'withdrawProgramInvitation',summary:'Withdraw an unanswered invitation',security:staff,parameters:[programParam,invitationParam],requestBody:staffBody(withdrawInvitation),responses:staffSuccess(invitationDtoSchema,'Current invitation state')},
  },
  '/api/v1/programs/{programId}/invitations/{invitationId}/retry-email':{
    post:{tags:['Event invitations'],operationId:'retryProgramInvitationEmail',summary:'Retry delivery for the same invitation',security:staff,parameters:[programParam,invitationParam],responses:{...staffSuccess(invitationDtoSchema,'Current invitation and delivery state'),'503':{description:'Delivery system unavailable',content:json(errorSchema)}}},
  },
  '/invitation-response/{invitationId}/{choice}':{
    get:invitationResponse,
    head:{tags:['Event invitations'],operationId:'headArtistInvitationResponse',summary:'Read-only link probe',parameters:[invitationParam,{name:'choice',in:'path',required:true,schema:{type:'string',enum:['accept','decline']}},{name:'token',in:'query',required:true,schema:input(responseBearer)}],responses:{'200':{description:'No invitation response is written.'},'400':{description:'Malformed link; no invitation response is written'}}},
  },
};
