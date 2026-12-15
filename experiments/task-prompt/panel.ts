// Metadata follows the site workbench's offline catalog. No catalog source is
// executable: a panel receives a finite projection, never a host or an installer.
import { mergeCatalogComponents, STATIC_CATALOG, type CatalogComponent } from '../../site/workbench/catalog';

const fields = ['task','status','digest'] as const;
type Field = typeof fields[number];
type View = Partial<Record<Field, string>>;
type Pinned = {item:CatalogComponent; fields:Field[]};
const id = 'local-task-inspector';
export function proposePanel(detail:boolean):string {
  return JSON.stringify({version:1, fields:detail ? [...fields] : fields.slice(0,2)});
}
export class Panel {
  private next?:Pinned;
  private live?:Pinned;
  private previous?:Pinned;
  constructor(private clean:boolean) {}
  get active(){return this.live?.item.sha256;}
  get candidate(){return this.next?.item;}
  get rollbackPin(){return this.previous?.item.sha256;}
  async preview(source:string){
    if(this.clean || source.length>512) throw Error('Panel disabled or over budget');
    const data=JSON.parse(source);
    if(data?.version!==1 || !Array.isArray(data.fields) || data.fields.length<1 || data.fields.length>3 ||
      new Set(data.fields).size!==data.fields.length || data.fields.some((f:unknown)=>!fields.includes(f as Field)) ||
      source!==JSON.stringify({version:1,fields:data.fields})) throw Error('Unknown panel field or authority');
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(source));
    const sha256=Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,'0')).join('');
    const item:CatalogComponent={id,name:'Receipt inspector',version:'0.1.0',witWorld:'local:task/receipt-view@1',
      sha256,status:'Implemented',summary:'Selected receipt fields only',capabilities:['read:receipt-projection'],source,origin:'static'};
    const catalog=mergeCatalogComponents([...STATIC_CATALOG,Object.freeze(item)],[]);
    this.next={item:catalog.find(x=>x.id===id)!,fields:data.fields};
    return this.next.item;
  }
  enable(pin:string){
    if(!this.next || this.next.item.sha256!==pin) throw Error('Preview changed');
    this.previous=this.live; this.live=this.next; this.next=undefined;
  }
  rollback(pin:string){
    if(!this.previous || this.rollbackPin!==pin) throw Error('No matching previous panel');
    this.live=this.previous; this.previous=undefined; this.next=undefined;
  }
  disable(){this.live=this.next=this.previous=undefined;}
  project(receipt:View){return (this.live?.fields??[]).map(f=>`${f}: ${(receipt[f]??'—').slice(0,128)}`).join('\n');}
}
