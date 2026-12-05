// Metadata gate for the future Trading Hyperdrive binding change.
// A successful temporary Worker SQL proof is mandatory before accepting
// a candidate; neither shared nor legacy Mkety pools qualify.
export function assertRestrictedBinding({resource,expectedId,proof}){
 if(!/^[a-f0-9]{32}$/i.test(expectedId||'')||resource?.id!==expectedId)throw Error('unexpected Hyperdrive identity');
 const origin=resource.origin;
 if(resource.name!=='mkety-trading-replica-vpc'||origin?.database!=='mkety'||origin?.user!=='trading_replica_vpc'||! /^[a-f0-9-]{36}$/i.test(origin.service_id??origin.vpc_service_id??'')||origin.access_client_id||resource.caching?.disabled!==true)throw Error('restricted VPC metadata gate failed');
 const p=proof?.probe;
 if(proof?.hyperdriveId!==expectedId||proof.ok!==true||proof.cleanup!=='deleted'||proof.productionBindingChanged!==false||p?.ok!==true||p.restrictedRole!==true||p.readOnly!==true||p.fenced!==true||p.lockVerified!==true||p.authority!=='d1'||p.epoch!==1)throw Error('verified Trading SQL and cleanup proof required');
 return true;
}
